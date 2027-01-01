# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real dialog selection reaches the backend and its owner-only grant store."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from unittest.mock import AsyncMock, create_autospec

import pytest
from textual.app import App, ComposeResult
from textual.widgets import Checkbox, Collapsible, RadioButton, Static

from chrys.app.tui.screens.dialogs.approval import ApprovalDialog
from chrys.app.tui.screens.dialogs.approval.bodies.file_edit import ApprovalDiffPreview
from chrys.app.tui.screens.dialogs.approval.body import ApprovalBody
from chrys.app.tui.screens.main import MainScreen
from chrys.app.tui.widgets.diff_view import DiffView
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, Warning
from chrys.foundation.models.approval_reuse import ApprovalReuseOffer
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.judge import ApprovalJudge, JudgeVerdict
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.reuse_binding import ApprovalReuseBinding
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.tools.builtins.filesystem import FilesystemTools
from chrys.service.tools.builtins.shell import ShellTools
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.tui_app_harness import make_chrys_app
from tests.support.tui_helpers import click_when_settled
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, MAIN_SCREEN_BUILD_TIMEOUT, wait_for, with_wait_deadline


@pytest.mark.parametrize("save_ok", [True, False])
@pytest.mark.parametrize("mode", [ApprovalMode.MANUAL, ApprovalMode.AUTO])
async def test_tui_remember_selection_persists_or_reports_failure(tmp_path, monkeypatch, save_ok, mode):
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = ShellTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    if not save_ok:
        monkeypatch.setattr(binding.service.store, "add_many", lambda rules: False)
    bus, requests, warnings = EventBus(), [], []

    async def record_request(event):
        requests.append(event)

    async def record_warning(event):
        warnings.append(event)

    await bus.subscribe(ApprovalRequest, record_request)
    await bus.subscribe(Warning, record_warning)
    judge = create_autospec(ApprovalJudge, instance=True)
    judge.evaluate_request.return_value = JudgeVerdict(approved=False, reason="Human review needed")
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")), bus, reuse=binding, approval_mode=mode, approval_judge=judge
    )
    called = AsyncMock(spec=lambda: None)
    app = make_chrys_app(tmp_path / "ui-sessions", event_bus=bus)
    task = None
    try:
        async with app.run_test(size=(120, 45)) as pilot:
            await wait_for(
                lambda: isinstance(app.screen, MainScreen) and app.screen.is_mounted,
                pilot=pilot,
                description="main screen mounted",
            )
            context = FunctionInvocationContext(tools[0], {"command": "npm run test"})
            task = asyncio.create_task(middleware.process(context, called))
            await wait_for(
                lambda: (isinstance(app.screen, ApprovalDialog) and app.screen.is_mounted) or task.done(),
                pilot=pilot,
                description="backend approval dialog",
            )
            if task.done():
                await task
            assert isinstance(app.screen, ApprovalDialog)
            dialog = app.screen
            await wait_for(
                lambda: dialog.is_mounted and bool(dialog.query("#reuse-remember")),
                pilot=pilot,
                description="remember checkbox mounted",
            )
            if mode == ApprovalMode.AUTO:
                assert requests[0].judging is True
                assert dialog._flagged == JudgeVerdict(approved=False, reason="Human review needed")
                judge.evaluate_request.assert_awaited_once()
            else:
                judge.evaluate_request.assert_not_awaited()
            await click_when_settled(pilot, "#reuse-remember")
            await click_when_settled(pilot, "#reuse-workspace")
            await click_when_settled(pilot, "#approval-yes")
            await wait_for(task.done, pilot=pilot, description="approval saved and call executed")
            await task
            called.assert_awaited_once()
            assert len(requests) == 1
            if save_ok:
                grant = binding.service.rules()[0]
                assert grant.scope == "WORKDIR"
                await middleware.process(context, called)
                assert called.await_count == 2 and len(requests) == 1
                assert json.loads(middleware.drain_decisions()[-1]["grant_ids"]) == [grant.id]
                assert not warnings
            else:
                assert binding.service.rules() == []
                assert [event.code for event in warnings] == ["approval_reuse_save_failed"]
                assert "Allowed once" in warnings[0].message
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, record_request)
        await bus.unsubscribe(Warning, record_warning)


@pytest.mark.parametrize(
    ("change", "expected_previews", "expected_file"),
    [
        ("keep", ["saved\n"], b"changed"),
        ("undo", ["saved\n", "first"], b"first"),
        ("session_tmp", ["saved\n"], b"first"),
        ("before_write", ["saved\n"], b"first"),
        ("delete", [""], b"changed"),
        ("create", ["saved\n"], b"changed"),
        ("pending", ["saved\n", "first"], b"first"),
        ("failed", ["saved\n", "first"], b"first"),
    ],
)
@with_wait_deadline(ENGINE_TEST_WAIT_TIMEOUT)
async def test_overwrite_approval_follows_the_displayed_diff(
    tmp_path, monkeypatch, change, expected_previews, expected_file
):
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    session_dir = tmp_path.resolve() / "sessions" / "session-a"
    tool = FilesystemTools(runtime, session_dir, "session-a").write_file
    temporary = change == "session_tmp"
    target = (session_dir / "tmp" if temporary else tmp_path) / "notes.txt"
    if temporary:
        target.parent.mkdir(parents=True)
        plant_owner_only_bytes(target, b"first")
    elif change != "create":
        target.write_bytes(b"first")
    context = FunctionInvocationContext(
        tool,
        {
            "path": str(target) if temporary else target.name,
            "content": "" if temporary else "changed",
            "overwrite": True,
        },
    )
    bus = EventBus()
    requests = []

    blocked, release = asyncio.Event(), asyncio.Event()
    original = DiffView.prepare

    async def prepare(view):
        if len(requests) == 2 and change in ("pending", "failed"):
            blocked.set()
            await release.wait()
            if change == "failed":
                raise OSError("preview failed")
        await original(view)

    monkeypatch.setattr(DiffView, "prepare", prepare)

    async def save_before_preview(event: ApprovalRequest) -> None:
        requests.append(event)
        if len(requests) == 1:
            if change == "delete":
                await asyncio.to_thread(target.unlink)
            else:
                await asyncio.to_thread(target.write_bytes, b"saved\r\n")

    async def execute() -> None:
        if change == "before_write":
            await asyncio.to_thread(target.write_bytes, b"first")
        context.result = await context.function.invoke(context=context, skip_parsing=True)

    await bus.subscribe(ApprovalRequest, save_before_preview)
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")),
        bus,
        session_id="session-a",
        workspace_cwd=str(tmp_path),
        reuse=ApprovalReuseBinding(runtime, [tool]),
    )
    app = make_chrys_app(tmp_path / "ui-sessions", event_bus=bus)
    task = None
    try:
        async with app.run_test(size=(120, 45)) as pilot:
            await wait_for(
                lambda: isinstance(app.screen, MainScreen) and app.screen.is_mounted,
                pilot=pilot,
                timeout=MAIN_SCREEN_BUILD_TIMEOUT,
                description="main screen mounted",
            )
            task = asyncio.create_task(middleware.process(context, execute))
            previews = []
            previous = None
            for choice in ("#approval-yes", "#approval-no"):
                await wait_for(
                    lambda previous=previous: (
                        task.done()
                        or (
                            isinstance(app.screen, ApprovalDialog)
                            and app.screen.is_mounted
                            and app.screen is not previous
                            and (
                                blocked.is_set()
                                or any(preview.is_ready for preview in app.screen.query(ApprovalDiffPreview))
                            )
                        )
                    ),
                    pilot=pilot,
                    description="overwrite preview or finished write",
                )
                if task.done():
                    break
                previous = app.screen
                previews.append(app.screen.query_one(ApprovalDiffPreview)._before)
                if blocked.is_set():
                    preview = app.screen.query_one(ApprovalDiffPreview)
                    assert not preview.is_ready
                    await pilot.press("y")
                    await click_when_settled(pilot, "#approval-yes")
                    assert app.screen is previous and not task.done()
                    assert app.screen.query_one("#approval-yes").disabled
                    release.set()
                    await wait_for(
                        lambda preview=preview: (
                            preview.is_ready and app.screen.query_one("#approval-yes").disabled == (change == "failed")
                        ),
                        pilot=pilot,
                        description="refreshed preview settled",
                    )
                if change in ("undo", "pending", "failed", "session_tmp") and len(previews) == 1:
                    await asyncio.to_thread(target.write_bytes, b"first")
                await click_when_settled(pilot, choice)
            await wait_for(task.done, pilot=pilot, description="overwrite settled")
            await task
            assert previews == expected_previews
            assert target.read_bytes() == expected_file
            if change in ("before_write", "session_tmp"):
                assert "changed after approval" in str(context.result)
            if temporary:
                assert len(requests) == 1
                return
            (record,) = middleware.drain_decisions()
            action = json.loads(record["authorization"])["proposed_action"]
            assert action["operation"] == ("file.create" if change == "delete" else "file.overwrite")
    finally:
        release.set()
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, save_before_preview)


class _DialogHost(App):
    def compose(self) -> ComposeResult:
        yield Static("placeholder")


@pytest.mark.parametrize(
    ("remember", "scope", "extra", "expected"),
    [
        (False, "session", False, ""),
        (True, "session", False, "EXACT_SESSION"),
        (True, "workspace", False, "EXACT_WORKSPACE"),
        (True, "session", True, "PREFIX_SESSION"),
        (True, "workspace", True, "PREFIX_WORKSPACE"),
    ],
)
async def test_compact_controls_submit_explicit_reuse_choice(remember, scope, extra, expected):
    dialog = ApprovalDialog(
        caller_name="Code",
        tool_name="shell",
        args={"command": "npm run test"},
        reuse_offer=ApprovalReuseOffer("command", ("npm run test",), prefix=True),
    )
    results = []
    app = _DialogHost()
    async with app.run_test(size=(80, 24)) as pilot:
        await app.push_screen(dialog, results.append)
        await pilot.pause()
        assert not dialog.query_one("#reuse-options").display
        assert dialog.query_one("#approval-reason-section", Collapsible).collapsed
        assert dialog.query_one("#reuse-remember", Checkbox).render().plain.startswith("[ ]")
        if remember:
            await click_when_settled(pilot, "#reuse-remember")
            assert dialog.query_one("#reuse-options").display
            assert dialog.query_one("#reuse-remember", Checkbox).render().plain.startswith("[*]")
            await click_when_settled(pilot, f"#reuse-{scope}")
            assert dialog.query_one(f"#reuse-{scope}", RadioButton).render().plain.startswith("(*)")
        if extra:
            await click_when_settled(pilot, "#reuse-advanced CollapsibleTitle")
            await click_when_settled(pilot, "#reuse-extra-args")
            extra_control = dialog.query_one("#reuse-extra-args", Checkbox)
            warning = dialog.query_one("#reuse-warning")
            assert warning.display
            assert warning.parent is extra_control.parent
            assert warning.region.y >= extra_control.region.bottom
            assert warning.region.x == extra_control.region.x
            await click_when_settled(pilot, "#reuse-advanced CollapsibleTitle")
        await click_when_settled(pilot, "#approval-yes")
        assert results == [(True, "", None)]
        assert dialog.remember_choice == expected


async def test_disabling_remember_clears_hidden_extra_arguments():
    dialog = ApprovalDialog(
        caller_name="",
        tool_name="shell",
        reuse_offer=ApprovalReuseOffer("command", ("npm run test",), prefix=True),
    )
    app = _DialogHost()
    async with app.run_test() as pilot:
        await app.push_screen(dialog)
        await click_when_settled(pilot, "#reuse-remember")
        await click_when_settled(pilot, "#reuse-advanced CollapsibleTitle")
        await click_when_settled(pilot, "#reuse-extra-args")
        await click_when_settled(pilot, "#reuse-remember")
        assert not dialog.query_one("#reuse-extra-args", Checkbox).value
        assert not dialog.query_one("#reuse-warning").display
        assert dialog.query_one("#reuse-advanced", Collapsible).collapsed
        await click_when_settled(pilot, "#reuse-remember")
        await click_when_settled(pilot, "#approval-yes")
        assert dialog.remember_choice == "EXACT_SESSION"


@pytest.mark.parametrize("kind", ["command", "files"])
async def test_offer_without_prefix_hides_extra_arguments(kind):
    dialog = ApprovalDialog(
        caller_name="",
        tool_name="tool",
        reuse_offer=ApprovalReuseOffer(kind, ("target",)),
    )
    app = _DialogHost()
    async with app.run_test() as pilot:
        await app.push_screen(dialog)
        await click_when_settled(pilot, "#reuse-remember")
        assert not dialog.query("#reuse-extra-args")
        label = dialog.query_one("#reuse-remember", Checkbox).label.plain
        assert label == (
            "Don't ask again to modify these files" if kind == "files" else "Don't ask again for this command"
        )
        await click_when_settled(pilot, "#reuse-workspace")
        await click_when_settled(pilot, "#approval-yes")
        assert dialog.remember_choice == "EXACT_WORKSPACE"


@pytest.mark.parametrize("decision", ["edited", "declined", "auto_approved"])
async def test_remember_controls_do_not_grant_on_non_explicit_or_edited_approval(decision):
    body = ApprovalBody(modified_args=lambda: {"command": "npm run lint"}) if decision == "edited" else None
    dialog = ApprovalDialog(
        caller_name="",
        tool_name="shell",
        approval_body=body,
        reuse_offer=ApprovalReuseOffer("command", ("npm run test",), prefix=True),
    )
    results = []
    app = _DialogHost()
    async with app.run_test() as pilot:
        await app.push_screen(dialog, results.append)
        await click_when_settled(pilot, "#reuse-remember")
        if decision == "auto_approved":
            dialog.receive_verdict(JudgeVerdict(approved=True, reason="Safe command"))
            await pilot.pause()
        else:
            await click_when_settled(pilot, "#approval-no" if decision == "declined" else "#approval-yes")
        assert dialog.remember_choice == ""
        assert results == [(decision != "declined", "", {"command": "npm run lint"} if decision == "edited" else None)]


async def test_reuse_scope_keyboard_selection_does_not_approve():
    dialog = ApprovalDialog(
        caller_name="",
        tool_name="shell",
        reuse_offer=ApprovalReuseOffer("command", ("npm run test",)),
    )
    results = []
    app = _DialogHost()
    async with app.run_test() as pilot:
        await app.push_screen(dialog, results.append)
        await click_when_settled(pilot, "#reuse-remember")
        await pilot.press("tab", "right", "space", "escape")
        assert dialog.query_one("#reuse-workspace", RadioButton).value
        assert app.screen is dialog and results == []
        await pilot.press("y")
        assert dialog.remember_choice == "EXACT_WORKSPACE"
        assert results == [(True, "", None)]


async def test_deferred_auto_approval_never_saves_a_reuse_grant(tmp_path):
    runtime = SessionEnvironment.capture("session-a", Workspace.from_cwd(str(tmp_path)))
    runtime = replace(runtime, platform=replace(runtime.platform, config_dir=tmp_path / "config"))
    tools = ShellTools(runtime).tools()
    binding = ApprovalReuseBinding(runtime, tools)
    bus, requests = EventBus(), []

    async def record_request(event):
        requests.append(event)

    await bus.subscribe(ApprovalRequest, record_request)
    judge = create_autospec(ApprovalJudge, instance=True)
    judge.evaluate_request.return_value = JudgeVerdict(approved=True, reason="Safe command")
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")),
        bus,
        reuse=binding,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=judge,
    )
    called = AsyncMock(spec=lambda: None)
    app = make_chrys_app(tmp_path / "ui-sessions", event_bus=bus)
    try:
        async with app.run_test(size=(120, 45)) as pilot:
            await wait_for(
                lambda: isinstance(app.screen, MainScreen) and app.screen.is_mounted,
                pilot=pilot,
                description="main screen mounted",
            )
            screen = app.screen
            for _ in range(2):
                await middleware.process(FunctionInvocationContext(tools[0], {"command": "npm run test"}), called)
                assert app.screen is screen
                assert binding.service.rules() == []
            assert len(requests) == judge.evaluate_request.await_count == called.await_count == 2
            assert all(request.judging and request.reuse_offer is not None for request in requests)
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, record_request)


@pytest.mark.parametrize(("workspace", "label"), [(True, "This workspace"), (False, "This working directory")])
async def test_shared_approval_label_matches_session_membership(workspace, label):
    dialog = ApprovalDialog(
        caller_name="Code",
        tool_name="shell",
        args={"command": "npm run test"},
        reuse_offer=ApprovalReuseOffer("command", ("npm run test",), workspace=workspace),
    )
    app = _DialogHost()
    async with app.run_test() as pilot:
        await app.push_screen(dialog)
        await click_when_settled(pilot, "#reuse-remember")
        assert dialog.query_one("#reuse-workspace", RadioButton).label.plain == label
