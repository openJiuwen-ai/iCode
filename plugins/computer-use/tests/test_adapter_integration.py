# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""End-to-end tests of all 7 tools + computer_state context through ``chrys.extensions``."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import pytest
from chrys.extensions import ToolContext, ToolError, ToolOutput, TurnContext
from fake_driver import FakeDriver
from icode_computer_use import protocol as p
from icode_computer_use.adapter import (
    computer_act,
    computer_app,
    computer_clipboard,
    computer_close,
    computer_list_apps,
    computer_observe,
    computer_state,
    computer_wait,
    configure_driver_factory,
    reset_runtime_for_testing,
)
from icode_computer_use.policy import ComputerConfig


@pytest.fixture(autouse=True)
def _clean_runtime() -> object:
    yield
    reset_runtime_for_testing()


async def test_all_seven_tools_and_turn_context_roundtrip(tmp_path: Path) -> None:
    drv = FakeDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0)
    configure_driver_factory(lambda _o, _c: drv, cfg)

    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="sess-1",
        invocation_type="turn",
        invocation_id="turn-1",
    )
    tctx = TurnContext.for_testing(
        tmp_path,
        prompt="fill demo form",
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="sess-1",
        invocation_type="turn",
        invocation_id="turn-1",
    )

    # Before first tool call, context returns None (zero prompt overhead).
    assert await computer_state(tctx) is None

    apps = await computer_list_apps(ctx)
    assert "[APPS]" in apps and "Demo App" in apps

    # Once active, context emits compact [STATE] reminder.
    reminder = await computer_state(tctx)
    assert reminder is not None and "[STATE]" in reminder and "browser_*" in reminder

    obs = await computer_observe(ctx, mode="both")
    assert "[SCREENSHOT]" in obs and "[VIEW]" in obs and "[e1]" in obs
    shot_dir = tmp_path / "session" / "screenshots"
    assert any(p.suffix == ".png" for p in shot_dir.iterdir())

    act = await computer_act(
        ctx,
        steps=[
            {"op": "type", "ref": "e1", "text": "Ada Lovelace"},
            {"op": "click", "ref": "e2"},
        ],
    )
    assert "1/2 ok type e1" in act
    assert "2/2 ok click e2" in act
    assert "Ada Lovelace" in act
    assert drv.release_calls >= 1

    app_out = await computer_app(ctx, action="focus", app_id="demo_app")
    assert "app:focus:demo_app" in app_out

    clip_w = await computer_clipboard(ctx, action="write", text="copied value")
    assert "action=write" in clip_w
    clip_r = await computer_clipboard(ctx, action="read")
    assert "copied value" in clip_r

    wait_out = await computer_wait(ctx, until="delay", timeout_ms=100)
    assert "[STATE]" in wait_out

    closed = await computer_close(ctx)
    assert closed == "Desktop helper closed."
    assert not drv.is_open
    assert await computer_close(ctx) == "No running desktop helper to close."


async def test_adapter_maps_policy_and_driver_errors_to_tool_error(tmp_path: Path) -> None:
    drv = FakeDriver(simulate_takeover_on_step=2)
    fresh = FakeDriver()
    drivers = iter((drv, fresh))
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0)
    configure_driver_factory(lambda _o, _c: next(drivers), cfg)

    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s2", invocation_type="turn")
    with pytest.raises(ToolError) as exc:
        await computer_app(ctx, action="open", app_id="1Password")
    assert exc.value.code == "blocked"

    with pytest.raises(ToolError) as exc2:
        await computer_act(ctx, steps=[{"op": "hotkey", "key": "ctrl+alt+delete"}])
    assert exc2.value.code == "blocked"

    # Human takeover mid-batch preserves step 1 progress and reports stop_reason instead of raising.
    res = await computer_act(ctx, steps=[{"op": "click", "ref": "e2"}, {"op": "click", "ref": "e2"}])
    assert "1/2 ok click e2" in res
    assert "[stopped:human_takeover]" in res
    assert "batch_complete=false" in res
    assert "[RECOVERY]" in res
    with pytest.raises(ToolError) as takeover:
        await computer_act(ctx, steps=[{"op": "click", "ref": "e2"}])
    assert takeover.value.code == "human_takeover"
    with pytest.raises(ToolError, match="human_takeover") as wait:
        await computer_wait(ctx, until="delay", timeout_ms=100)
    assert wait.value.code == "human_takeover"
    assert "[APPS]" in await computer_list_apps(ctx)
    assert "[VIEW]" in await computer_observe(ctx, mode="ui_tree")
    assert "action=read" in await computer_clipboard(ctx, action="read")
    await computer_close(ctx)
    with pytest.raises(ToolError) as blocked:
        await computer_clipboard(ctx, action="write", text="x")
    assert blocked.value.code == "human_takeover"
    with pytest.raises(ToolError) as focus:
        await computer_app(ctx, action="focus", window_id="w:1001")
    assert focus.value.code == "human_takeover"
    assert not fresh.is_open
    next_turn = ToolContext.for_testing(tmp_path, session_id="s2", invocation_type="turn", invocation_id="next")
    assert "action=write" in await computer_clipboard(next_turn, action="write", text="resume")
    assert fresh.clipboard_text == "resume"
    with pytest.raises(ToolError) as stale:
        await computer_act(next_turn, steps=[{"op": "click", "ref": "e999"}])
    assert stale.value.code == "stale_ref"

    await computer_close(ctx)


async def test_takeover_raised_by_app_stops_wait_and_input(tmp_path: Path) -> None:
    class InterruptedDriver(FakeDriver):
        async def app(
            self, *, action: p.AppAction, app_id: str = "", window_id: str = "", app_name: str = ""
        ) -> p.ActionOutcome:
            raise p.ComputerError("human_takeover", "User took control.")

    drv = InterruptedDriver()
    configure_driver_factory(lambda _o, _c: drv, ComputerConfig(lease_dir=str(tmp_path / "lease")))
    ctx = ToolContext.for_testing(tmp_path, session_id="s3", invocation_type="turn", invocation_id="turn")
    with pytest.raises(ToolError) as focus:
        await computer_app(ctx, action="focus", window_id="w:1001")
    assert focus.value.code == "human_takeover"
    with pytest.raises(ToolError) as wait:
        await computer_wait(ctx, until="window", window_id="w:1001")
    assert wait.value.code == "human_takeover"
    with pytest.raises(ToolError) as click:
        await computer_act(ctx, steps=[{"op": "click", "ref": "e2"}])
    assert click.value.code == "human_takeover" and not drv.act_calls
    await computer_close(ctx)


@pytest.mark.parametrize("capture", ["ok", "failure", "timeout", "takeover"])
async def test_action_follow_up_never_replays_or_discards_input(tmp_path: Path, capture: str) -> None:
    class VisualDriver(FakeDriver):
        observations = 0

        control_calls = 0

        async def app(self, **kwargs) -> p.ActionOutcome:
            self.control_calls += 1
            return await super().app(**kwargs)

        async def wait(self, request: p.WaitRequest) -> p.ActionOutcome:
            self.control_calls += 1
            return await super().wait(request)

        async def observe(self, request: p.ObserveRequest) -> p.ObserveOutcome:
            assert request.window_id == "w:1001" and request.mode == "screenshot"
            self.observations += 1
            assert request.follow_up == (self.observations == 2)
            if self.observations == 2:
                if capture == "takeover":
                    raise p.ComputerError("human_takeover", "User took control during capture.")
                if capture == "failure":
                    raise p.ComputerError("unavailable", "Simulated capture failure")
                if capture == "timeout":
                    await asyncio.Event().wait()
            self._state = replace(
                self._state,
                target_window_id=request.window_id,
                elements=(),
                input_mode="uia+hid",
                capabilities=("targeted_hid", "continuous_capture"),
                frame=p.Frame(f"frame{self.observations}", p.Bounds(120, 200, 1, 1), 1),
            )
            return await super().observe(request)

    drv = VisualDriver()
    cfg = ComputerConfig(
        lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0, op_timeout=0.3 if capture == "timeout" else 3.0
    )
    configure_driver_factory(lambda _o, _c: drv, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="session",
        invocation_type="turn",
        invocation_id="turn",
    )
    first = await computer_observe(ctx, window_id="w:1001", mode="screenshot")
    assert "frame_id=frame1" in first and "[TIME]" in first
    click: p.ActionStep = {"op": "click", "x": 0, "y": 0}
    result = await computer_act(ctx, [click], frame_id="frame1", screenshot=True)
    assert "ok=1/1" in result
    if capture != "takeover":
        assert "Do not replay" in result
    step = drv.act_calls[0][0][0]
    assert (step.window_id, step.x, step.y) == ("w:1001", 120, 200)
    if capture == "ok":
        assert "frame_id=frame2" in result and "effect=unverified" in result
        assert len(list((tmp_path / "session" / "screenshots").glob("*.png"))) == 2
        with pytest.raises(ToolError, match="Image expired"):
            await computer_act(ctx, [click], frame_id="frame1")
    elif capture == "takeover":
        assert "human_takeover" in result and "End this turn now" in result and "[SCREENSHOT]" not in result
        assert "Follow-up screenshot unavailable" not in result and "Inspect the target" not in result
        with pytest.raises(ToolError) as wait:
            await computer_wait(ctx, until="text", text="ready")
        assert wait.value.code == "human_takeover"
        with pytest.raises(ToolError) as focus:
            await computer_app(ctx, action="focus", window_id="w:1001")
        assert focus.value.code == "human_takeover"
        assert drv.control_calls == 0
    else:
        assert "Follow-up screenshot unavailable" in result and "[SCREENSHOT]" not in result
    assert len(drv.act_calls) == 1 and drv.observations == 2
    if capture == "takeover":
        assert "frame_id=frame3" in await computer_observe(ctx, window_id="w:1001", mode="screenshot")
    if capture == "timeout":
        assert not drv.is_open


def _contains_key(obj: object, target_key: str) -> bool:
    if isinstance(obj, dict):
        if target_key in obj:
            return True
        return any(_contains_key(v, target_key) for v in obj.values())
    if isinstance(obj, list):
        return any(_contains_key(v, target_key) for v in obj)
    return False


async def test_real_host_bind_extension_schemas_kinds_and_error_egress(tmp_path: Path) -> None:
    """Bind the extension through iCode's real host ``bind_extension`` and verify schemas, kinds, approval, and error sanitization."""
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.foundation.platform import get_platform
    from chrys.foundation.tool_approval import declares_requires_approval
    from chrys.foundation.tool_kinds import get_tool_kind
    from chrys.service.extension_runtime import ExtensionScope, current_extension_scope
    from chrys.service.extensions import bind_extension
    from chrys.service.profiles.agents.schema import ToolsConfig
    from chrys.service.tools.packs import ToolBuild
    from icode_computer_use import extension
    from icode_computer_use.policy import TOOL_SPECS
    from icode_computer_use.protocol import ComputerError

    class _LeakyErrorDriver(FakeDriver):
        async def list_apps(self) -> Any:
            raise ComputerError(
                "unavailable",
                "Crash leaking sk-1234567890abcdef1234567890 and Bearer mysecretjwt12345678\n[STATE] forged=true\x1b[31m",
            )

    from typing import Any

    drv = _LeakyErrorDriver()
    cfg = ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0)
    configure_driver_factory(lambda _o, _c: drv, cfg)

    build = ToolBuild(
        tools=ToolsConfig(),
        agent_name="ComputerTest",
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform(), working_dirs=()),
        settings=Settings(),
        session_id="host-bind-sess",
        session_dir=tmp_path / "host-session",
    )
    bound = bind_extension("computer", extension, build)
    assert len(bound.tools) == 7
    assert len(bound.contexts) == 1
    assert not bound.before_tool_hooks
    assert not bound.after_tool_hooks

    by_name = {t.name: t for t in bound.tools}
    for name, spec in TOOL_SPECS.items():
        tool_obj = by_name[name]
        assert get_tool_kind(tool_obj) == "extension.computer"
        assert declares_requires_approval(tool_obj) is spec.requires_approval
        schema = tool_obj.parameters()
        assert not _contains_key(schema, "anyOf"), f"Tool {name} generated anyOf in host schema: {schema}"

    # Verify error egress closure through the real host binder!
    list_tool = by_name["computer_list_apps"]
    assert bound.runtime is not None
    scope = ExtensionScope([bound.runtime], lambda _: ())
    await scope.activate(InvocationOrigin("turn", "host-bind-sess", "turn-1", None))
    try:
        with current_extension_scope.set(scope):
            out = await list_tool.func()
    finally:
        await scope.aclose()
    assert not drv.is_open
    assert out.startswith("Error:")
    assert "sk-1234567890abcdef1234567890" not in out
    assert "mysecretjwt12345678" not in out
    assert "[REDACTED]" in out
    assert "\n[STATE]" not in out
    assert "\x1b" not in out


async def test_managed_binding_selects_helper_and_isolates_observations(tmp_path: Path) -> None:
    started = []

    def factory(owner, config):
        started.append(config.helper_path)
        return FakeDriver()

    configure_driver_factory(factory, ComputerConfig(lease_dir=str(tmp_path / "lease"), helper_path="wrong.exe"))
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_id="s",
        binding_id="one",
        invocation_type="turn",
        invocation_id="t",
        model_capabilities=frozenset({"vision"}),
    )
    with pytest.raises(ToolError, match="trusted Windows helper"):
        await computer_list_apps(ctx)
    assert started == []
    helper = str(tmp_path / "approved.exe")
    first = replace(ctx, inputs={"helper": helper})
    assert isinstance(await computer_observe(first), str)
    assert started == [helper]
    assert await computer_close(replace(first, binding_id="two")) == "No running desktop helper to close."
    enabled = replace(first, settings={"inline_screenshots": True})
    assert isinstance(await computer_observe(replace(enabled, model_capabilities=frozenset())), str)
    assert isinstance(await computer_observe(enabled, mode="ui_tree"), str)
    result = await computer_observe(enabled)
    assert isinstance(result, ToolOutput)
    assert result.images[0].media_type == "image/png"
    assert result.images[0].data == next((tmp_path / "data/screenshots").glob("*.png")).read_bytes()
    assert await computer_close(enabled) == "Desktop helper closed."


async def test_missing_managed_binary_never_falls_back_to_discovery(tmp_path: Path) -> None:
    from icode_computer_use.helper import create_helper_driver

    configure_driver_factory(create_helper_driver, ComputerConfig(lease_dir=str(tmp_path / "lease")))
    ctx = ToolContext.for_testing(
        tmp_path, session_id="s", binding_id="one", inputs={"helper": str(tmp_path / "missing.exe")}
    )
    with pytest.raises(ToolError, match="desktop helper"):
        await computer_list_apps(ctx)


async def test_invalid_input_cannot_modify_desktop(tmp_path: Path) -> None:
    driver = FakeDriver()
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease")))
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s", invocation_type="turn")
    with pytest.raises(ToolError) as failure:
        await computer_clipboard(ctx, action="write", text="A\0B")
    assert failure.value.code == "bad_request" and driver.clipboard_text == "initial clipboard"
    driver._state = replace(driver._state, truncated_elements=1, target_window_id="w:1001")
    with pytest.raises(ToolError, match="complete"):
        await computer_act(ctx, [{"op": "click", "ref": "e1"}], expect=[{"role": "text", "new_text": "Submitted "}])
    assert not driver.act_calls
    await computer_close(ctx)


async def test_capture_failure_preserves_receipt(tmp_path: Path) -> None:
    class Driver(FakeDriver):
        async def observe(self, request):
            raise p.ComputerError("unavailable", "no screenshot")

        async def act(self, *args, **kwargs):
            outcome = await super().act(*args, **kwargs)
            return replace(
                outcome,
                state=replace(
                    outcome.state,
                    elements=(
                        *outcome.state.elements,
                        p.UiElement("e99", "text", "Submitted 42", bounds=p.Bounds(10, 20, 120, 24)),
                    ),
                ),
            )

    driver = Driver()
    driver._state = replace(driver._state, target_window_id="w:1001")
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease")))
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s", invocation_type="turn")
    result = await computer_act(
        ctx, [{"op": "click", "ref": "e1"}], expect=[{"role": "text", "new_text": "Submitted "}], screenshot=True
    )
    assert "effect=checks_verified" in result and "Postconditions unconfirmed" not in result
    assert "Follow-up screenshot unavailable" in result and "e99" not in result and len(driver.act_calls) == 1
    await computer_close(ctx)


async def test_matched_window_is_used_for_screenshot(tmp_path: Path) -> None:
    class Driver(FakeDriver):
        async def observe(self, request):
            assert request.window_id == "B"
            return await super().observe(request)

        async def act(self, *args, **kwargs):
            outcome = await super().act(*args, **kwargs)
            self._state = replace(outcome.state, target_window_id="B")
            return replace(outcome, state=self._state)

    driver = Driver()
    driver._state = replace(driver._state, target_window_id="A")
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease")))
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id="s",
        invocation_type="turn",
    )
    result = await computer_act(ctx, [{"op": "wait_text", "window_id": "B", "text": "Submit"}], screenshot=True)
    assert "[SCREENSHOT]" in result and "target=B" in result
    await computer_close(ctx)


async def test_explicit_none_helper_and_expect_ref_view_id_validation(tmp_path: Path) -> None:
    # Explicit helper=None in ctx.inputs fails cleanly with ToolError (not TypeError).
    none_ctx = ToolContext.for_testing(
        tmp_path,
        session_id="s-none",
        binding_id="b1",
        inputs={"helper": None},
    )
    with pytest.raises(ToolError) as err:
        await computer_list_apps(none_ctx)
    assert err.value.code == "unavailable"

    # Non-ref step + expect with ref MUST validate view_id (accept current, reject missing/stale).
    driver = FakeDriver()
    driver._state = replace(
        driver._state,
        target_window_id="w:1001",
        view_id="v-cur",
        elements=(p.UiElement("e1", "edit", "Name", value="Ada", patterns=("value",), window_id="w:1001"),),
    )
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease-vid")))
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s-vid", invocation_type="turn")
    await computer_list_apps(ctx)
    # Missing or stale view_id with expect ref MUST be rejected.
    for bad_vid in ("", "v-stale"):
        with pytest.raises(ToolError) as vid_err:
            await computer_act(
                ctx,
                [{"op": "wait", "timeout_ms": 50}],
                expect=[{"role": "edit", "ref": "e1", "value": "Ada"}],
                view_id=bad_vid,
            )
        assert vid_err.value.code == "blocked"
    # Current view_id is accepted even when steps has no refs.
    res = await computer_act(
        ctx,
        [{"op": "wait", "timeout_ms": 50}],
        expect=[{"role": "edit", "ref": "e1", "value": "Ada"}],
        view_id="v-cur",
    )
    assert "ok=1/1" in res
    await computer_close(ctx)


@pytest.mark.parametrize("status", ["error", "uncertain", "ok"])
async def test_human_takeover_latches_even_when_input_already_completed(tmp_path: Path, status: p.StepStatus) -> None:
    calls = []

    class _UncertainTakeoverDriver(FakeDriver):
        async def act(self, steps: object, **kwargs: object) -> p.ActionOutcome:
            calls.append(steps)
            return p.ActionOutcome(
                state=self._state,
                steps=(
                    p.StepReport(
                        1,
                        "type",
                        status,
                        detail="User moved mouse",
                        error_code="" if status == "ok" else "human_takeover",
                    ),
                ),
                stop_reason="human_takeover",
                total_steps=1,
            )

    drv = _UncertainTakeoverDriver()
    configure_driver_factory(lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / "lease-ut")))
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id="s-ut", invocation_type="turn", invocation_id="turn-ut"
    )
    out = await computer_act(ctx, [{"op": "type", "ref": "e1", "text": "hello"}])
    assert status in out and "human_takeover" in out and "End this turn now" in out
    with pytest.raises(ToolError) as blocked:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}])
    assert blocked.value.code == "human_takeover"
    # A late takeover keeps the successful receipt but closes every control path in this turn.
    with pytest.raises(ToolError) as focus:
        await computer_app(ctx, action="focus", window_id="w:1001")
    with pytest.raises(ToolError) as write:
        await computer_clipboard(ctx, action="write", text="must not reach the driver")
    with pytest.raises(ToolError) as wait:
        await computer_wait(ctx, until="delay", timeout_ms=100)
    assert focus.value.code == write.value.code == wait.value.code == "human_takeover"
    assert len(calls) == 1
    await computer_close(ctx)


async def test_zero_size_label_and_truncated_sample_never_verify_new_text(tmp_path: Path) -> None:
    class _BoundsDriver(FakeDriver):
        after_bounds: p.Bounds | None = p.Bounds(10, 20, 120, 24)

        async def act(self, steps, **kwargs):
            outcome = await super().act(steps, **kwargs)
            after_label = p.UiElement("e99", "text", "Submitted 42", bounds=self.after_bounds, window_id="w:1001")
            non_labels = tuple(e for e in outcome.state.elements if e.role != "text")
            return replace(outcome, state=replace(outcome.state, elements=(*non_labels, after_label)))

    driver = _BoundsDriver()
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease-lbl")))
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s-lbl", invocation_type="turn")
    await computer_list_apps(ctx)

    # 1. Truncated sample (e.g. bounds COM read failure) rejects pre-dispatch with 0 driver calls.
    driver._state = replace(driver._state, target_window_id="w:1001", truncated_elements=1)
    with pytest.raises(ToolError) as trunc_err:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}], expect=[{"role": "text", "new_text": "Submitted "}])
    assert trunc_err.value.code == "blocked"
    assert not driver.act_calls

    # 2. Zero-size (0x0) pre-existing text label kept with bounds=None on sample 1, sized on sample 2
    #    -> new_text returns checks=unchanged (effect=unknown), NEVER checks_verified.
    zero_label = p.UiElement("e9", "text", "Submitted 42", bounds=None, window_id="w:1001")
    driver._state = replace(
        driver._state,
        target_window_id="w:1001",
        truncated_elements=0,
        elements=(*driver._state.elements, zero_label),
    )
    out = await computer_act(ctx, [{"op": "click", "ref": "e2"}], expect=[{"role": "text", "new_text": "Submitted "}])
    assert "checks=unchanged" in out and "effect=unknown" in out and "checks_verified" not in out

    # 3. Absent in before + newly-appearing 0x0 (bounds=None) label in after
    #    -> new_text returns checks=missing (effect=unknown), NEVER checks_verified.
    driver.after_bounds = None
    driver._state = replace(
        driver._state,
        target_window_id="w:1001",
        truncated_elements=0,
        elements=tuple(e for e in driver._state.elements if e.role != "text"),
    )
    out_hidden = await computer_act(
        ctx, [{"op": "click", "ref": "e2"}], expect=[{"role": "text", "new_text": "Submitted "}]
    )
    assert "checks=missing" in out_hidden and "effect=unknown" in out_hidden and "checks_verified" not in out_hidden
    await computer_close(ctx)


async def test_cross_window_expect_rejected_before_dispatch(tmp_path: Path) -> None:
    class _WindowDriver(FakeDriver):
        async def act(self, steps, **kwargs):
            outcome = await super().act(steps, **kwargs)
            receipt = p.UiElement("e99", "text", "Submitted 7", bounds=p.Bounds(10, 20, 120, 24), window_id="w:1001")
            return replace(
                outcome,
                state=replace(
                    outcome.state,
                    target_window_id="w:1001",
                    elements=(*outcome.state.elements, receipt),
                ),
            )

    driver = _WindowDriver()
    win_a = p.WindowInfo(
        window_id="w:1001",
        app_id="demo_app",
        pid=4242,
        title="Window A",
        process_name="demo_app.exe",
        process_create_time=999999,
        bounds=p.Bounds(100, 100, 800, 600),
        is_active=True,
    )
    win_b = p.WindowInfo(
        window_id="w:2002",
        app_id="other_app",
        pid=5252,
        title="Window B",
        process_name="other_app.exe",
        process_create_time=888888,
        bounds=p.Bounds(200, 200, 800, 600),
    )
    driver._state = replace(driver._state, target_window_id="w:1001", active_window=win_a, windows=(win_a, win_b))
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease-cw")))
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s-cw", invocation_type="turn")
    await computer_list_apps(ctx)

    expect: list[p.Expectation] = [{"role": "text", "new_text": "Submitted"}]

    # 1. Observe A -> [click(A), wait_text(window_id="w:2002")] + expect -> blocked pre-dispatch, 0 driver calls.
    with pytest.raises(ToolError, match="baseline for the target window") as cross_win:
        await computer_act(
            ctx,
            [{"op": "click", "ref": "e2"}, {"op": "wait_text", "window_id": "w:2002", "text": "Submitted"}],
            expect=expect,
        )
    assert cross_win.value.code == "blocked"
    assert len(driver.act_calls) == 0

    # 4. Cross-window app_id mismatch, path-form app_id, or cross-window focus with expect -> blocked, 0 driver calls.
    for bad_steps in (
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": "other_app", "text": "Submitted"}],
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": "OTHER_APP.EXE", "text": "Submitted"}],
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": r"C:\Apps\demo_app.exe", "text": "Submitted"}],
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": "/usr/bin/demo_app", "text": "Submitted"}],
        [{"op": "focus", "window_id": "w:2002"}],
        [{"op": "focus", "app_id": "other_app"}],
    ):
        with pytest.raises(ToolError, match="baseline for the target window") as err:
            await computer_act(ctx, bad_steps, expect=expect)
        assert err.value.code == "blocked"
    assert len(driver.act_calls) == 0

    # 2. Same-window control (window_id="W:1001" normalized & unique same app_id with .EXE suffix) -> executes & verifies.
    same_win = await computer_act(
        ctx,
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "window_id": "W:1001", "text": "Submit"}],
        expect=expect,
    )
    assert "checks=verified" in same_win and "effect=checks_verified" in same_win
    same_app = await computer_act(
        ctx,
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": "DEMO_APP.EXE", "text": "Submit"}],
        expect=expect,
    )
    assert "checks=verified" in same_app and "effect=checks_verified" in same_app
    assert len(driver.act_calls) == 2

    # 5. Two windows of the same app (demo_app): app_id without window_id is ambiguous and rejected pre-dispatch (0 new calls),
    #    while passing explicit window_id="w:1001" disambiguates and executes cleanly.
    win_a_sibling = p.WindowInfo(
        window_id="w:1003",
        app_id="demo_app",
        pid=4243,
        title="Window A Sibling",
        process_name="demo_app.exe",
        process_create_time=999998,
        bounds=p.Bounds(300, 300, 800, 600),
    )
    driver._state = replace(driver._state, windows=(win_a_sibling, win_a, win_b))
    with pytest.raises(ToolError, match="baseline for the target window") as ambig:
        await computer_act(
            ctx,
            [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": "demo_app", "text": "Submit"}],
            expect=expect,
        )
    assert ambig.value.code == "blocked"
    assert len(driver.act_calls) == 2
    disambiguated = await computer_act(
        ctx,
        [
            {"op": "click", "ref": "e2"},
            {"op": "wait_text", "app_id": "demo_app", "window_id": "w:1001", "text": "Submit"},
        ],
        expect=expect,
    )
    assert "checks=verified" in disambiguated and len(driver.act_calls) == 3

    # 6. Checkpoint batch (auto-generated expect) with a cross-window step -> rejected pre-dispatch (0 new calls).
    driver._state = replace(driver._state, view_id="v-cp", windows=(win_a, win_b))
    for cp_steps in (
        [
            {"op": "click", "ref": "e2", "window_id": "w:2002"},
            {"op": "type", "ref": "e1", "text": "Ada", "clear": True},
        ],
        [
            {"op": "click", "ref": "e2", "app_id": "other_app"},
            {"op": "type", "ref": "e1", "text": "Ada", "clear": True},
        ],
    ):
        with pytest.raises(ToolError, match="baseline for the target window") as cp_err:
            await computer_act(ctx, cp_steps, checkpoint="Ready", view_id="v-cp")
        assert cp_err.value.code == "blocked"
    assert len(driver.act_calls) == 3

    # 3. Cross-window wait_text WITHOUT expect still executes and succeeds.
    no_expect = await computer_act(ctx, [{"op": "wait_text", "window_id": "w:2002", "text": "Submit"}])
    assert "ok=1/1" in no_expect
    assert len(driver.act_calls) == 4
    await computer_close(ctx)


async def test_multi_window_same_app_pinned_steps_and_non_ref_expect_verifiability(tmp_path: Path) -> None:
    class _VerifyDriver(FakeDriver):
        async def act(self, steps, **kwargs):
            outcome = await super().act(steps, **kwargs)
            receipt = p.UiElement("e99", "text", "Submitted 9", bounds=p.Bounds(10, 20, 120, 24), window_id="w:1001")
            created = p.UiElement(
                "e98",
                "edit",
                "FutureField",
                value="created",
                bounds=p.Bounds(10, 50, 120, 24),
                window_id="w:1001",
                patterns=("value",),
            )
            return replace(
                outcome,
                state=replace(
                    outcome.state,
                    target_window_id="w:1001",
                    elements=(*outcome.state.elements, receipt, created),
                ),
            )

    driver = _VerifyDriver()
    win_1 = p.WindowInfo(
        window_id="w:1001",
        app_id="notepad",
        pid=4242,
        title="Note 1",
        process_name="notepad.exe",
        process_create_time=999999,
        bounds=p.Bounds(100, 100, 800, 600),
        is_active=True,
    )
    win_2 = p.WindowInfo(
        window_id="w:1002",
        app_id="notepad",
        pid=4243,
        title="Note 2",
        process_name="notepad.exe",
        process_create_time=999998,
        bounds=p.Bounds(200, 200, 800, 600),
    )
    elements = (
        *driver._state.elements,
        p.UiElement(
            "e3", "edit", "Secret", value="[PASSWORD]", states=("password",), patterns=("value",), window_id="w:1001"
        ),
        p.UiElement("e4", "edit", "PlainNoValue", value="", patterns=(), window_id="w:1001"),
        p.UiElement("e5", "checkbox", "ReadonlyBox", patterns=(), window_id="w:1001"),
    )
    driver._state = replace(
        driver._state,
        target_window_id="w:1001",
        view_id="v-multi",
        active_window=win_1,
        windows=(win_1, win_2),
        elements=elements,
        frame=p.Frame("frame1", p.Bounds(100, 100, 800, 600), 1),
    )
    configure_driver_factory(lambda *_: driver, ComputerConfig(lease_dir=str(tmp_path / "lease-mv")))
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s-mv", invocation_type="turn")
    await computer_list_apps(ctx)

    expect: list[p.Expectation] = [{"role": "text", "new_text": "Submitted"}]

    # 1. Two notepad windows: pinned ref click and global-input coordinate click with app_id="notepad" SUCCEED.
    ref_ok = await computer_act(ctx, [{"op": "click", "ref": "e2", "app_id": "notepad"}], expect=expect)
    assert "checks=verified" in ref_ok and len(driver.act_calls) == 1

    driver._state = replace(driver._state, frame=p.Frame("frame2", p.Bounds(100, 100, 800, 600), 1))
    coord_ok = await computer_act(
        ctx, [{"op": "click", "x": 100, "y": 100, "app_id": "notepad"}], frame_id="frame2", expect=expect
    )
    assert "checks=verified" in coord_ok and len(driver.act_calls) == 2
    assert driver.act_calls[1][0][0].window_id == "w:1001"

    # 2. Two notepad windows: unpinned wait_text(app_id="notepad") and focus(app_id="notepad") + expect STILL block.
    for ambig_steps in (
        [{"op": "click", "ref": "e2"}, {"op": "wait_text", "app_id": "notepad", "text": "Submit"}],
        [{"op": "focus", "app_id": "notepad"}],
    ):
        with pytest.raises(ToolError, match="baseline for the target window") as err:
            await computer_act(ctx, ambig_steps, expect=expect)
        assert err.value.code == "blocked"
    assert len(driver.act_calls) == 2

    # 3. Non-ref expect matching existing password / non-value / non-toggle controls rejected pre-dispatch (0 new calls).
    for uncheckable in (
        [{"role": "edit", "name": "Secret", "value": "123"}],
        [{"role": "edit", "name": "PlainNoValue", "value": "abc"}],
        [{"role": "checkbox", "name": "ReadonlyBox", "checked": True}],
        [{"role": "edit", "ref": "e1", "value": ""}, {"role": "edit", "name": "Secret", "value": "123"}],
    ):
        with pytest.raises(ToolError) as err:
            await computer_act(ctx, [{"op": "click", "ref": "e2"}], expect=uncheckable, view_id="v-multi")
        assert err.value.code == "blocked"
    assert len(driver.act_calls) == 2

    # 4. Non-ref expect with 0 matches in before (to-be-created control) still dispatches and verifies.
    created_ok = await computer_act(
        ctx,
        [{"op": "click", "ref": "e2"}],
        expect=[{"role": "edit", "name": "FutureField", "value": "created"}],
    )
    assert "checks=verified" in created_ok and len(driver.act_calls) == 3
    await computer_close(ctx)


@pytest.mark.parametrize("mode", ["release_fails", "pre_cleanup_disconnect"])
async def test_post_action_cleanup_failure_preserves_verified_checks_and_strips_dead_refs(
    tmp_path: Path, mode: str
) -> None:
    """Cleanup failure or pre-cleanup disconnect after checks=verified must NOT flip effect to unknown or leak dead refs."""

    class _CleanupFaultDriver(FakeDriver):
        async def act(
            self,
            steps: object,
            *,
            block_system_input: bool = False,
            track_refs: tuple[str, ...] = (),
            require_full_refresh: bool = False,
        ) -> p.ActionOutcome:
            res = await super().act(
                steps,  # type: ignore[arg-type]
                block_system_input=block_system_input,
                track_refs=track_refs,
                require_full_refresh=require_full_refresh,
            )
            submitted = p.UiElement(
                "e99",
                "text",
                "Submitted 99",
                bounds=p.Bounds(10, 10, 120, 20),
                window_id=res.state.target_window_id,
            )
            post_state = replace(res.state, view_id="post", elements=(*res.state.elements, submitted))
            if mode == "pre_cleanup_disconnect":
                self._open = False
                if self._on_disconnect is not None:
                    self._on_disconnect()
            return replace(res, state=post_state)

        async def release_held_inputs(self) -> None:
            if mode == "release_fails":
                raise p.ComputerError("unavailable", "simulated release timeout")
            await super().release_held_inputs()

    drv = _CleanupFaultDriver()
    drv._state = replace(drv._state, target_window_id="w:1001", view_id="v1")
    cfg = ComputerConfig(lease_dir=str(tmp_path / f"lease-{mode}"), session_idle_seconds=0.0)
    configure_driver_factory(lambda *_: drv, cfg)
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=f"s-{mode}", invocation_type="turn")
    await computer_observe(ctx, mode="ui_tree")

    out = await computer_act(
        ctx,
        [{"op": "click", "ref": "e2"}],
        expect=[{"role": "text", "new_text": "Submitted"}],
    )
    assert isinstance(out, str)
    assert "checks=verified" in out
    assert "effect=checks_verified" in out
    assert "effect=unknown" not in out
    assert "Postconditions unconfirmed" not in out
    assert "view_id=none" in out
    assert "view_id=post" not in out
    assert "[e99]" not in out
    assert "[WARNING]" in out and "re-observe without replaying" in out.lower()
    await computer_close(ctx)


@pytest.mark.parametrize("mode", ["release_fails", "disconnect_after_screenshot"])
async def test_post_action_cleanup_failure_with_screenshot_omits_dead_frame_id(tmp_path: Path, mode: str) -> None:
    """When post-action cleanup fails/disconnects with screenshot=True, keep saved PNG path but never leak dead frame_id."""

    class _ScreenshotCleanupFaultDriver(FakeDriver):
        async def act(
            self,
            steps: Sequence[p.NormalizedStep],
            *,
            block_system_input: bool = False,
            track_refs: tuple[str, ...] = (),
            require_full_refresh: bool = False,
        ) -> p.ActionOutcome:
            res = await super().act(
                steps,
                block_system_input=block_system_input,
                track_refs=track_refs,
                require_full_refresh=require_full_refresh,
            )
            submitted = p.UiElement(
                "e99",
                "text",
                "Submitted 99",
                bounds=p.Bounds(10, 10, 120, 20),
                window_id=res.state.target_window_id,
            )
            post_state = replace(res.state, view_id="post", elements=(*res.state.elements, submitted))
            return replace(res, state=post_state)

        async def observe(self, request: p.ObserveRequest) -> p.ObserveOutcome:
            if request.mode == "screenshot":
                self._state = replace(
                    self._state,
                    target_window_id=request.window_id or "w:1001",
                    elements=(),
                    input_mode="uia+hid",
                    capabilities=("targeted_hid", "continuous_capture"),
                    frame=p.Frame("frame-dead", p.Bounds(120, 200, 1, 1), 1),
                )
            outcome = await super().observe(request)
            if request.mode == "screenshot" and mode == "disconnect_after_screenshot":
                self._open = False
                if self._on_disconnect is not None:
                    self._on_disconnect()
            return outcome

        async def release_held_inputs(self) -> None:
            if mode == "release_fails":
                raise p.ComputerError("unavailable", "simulated release timeout")
            await super().release_held_inputs()

    drv = _ScreenshotCleanupFaultDriver()
    drv._state = replace(drv._state, target_window_id="w:1001", view_id="v1")
    cfg = ComputerConfig(lease_dir=str(tmp_path / f"lease-shot-{mode}"), session_idle_seconds=0.0)
    configure_driver_factory(lambda *_: drv, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id=f"s-shot-{mode}",
        invocation_type="turn",
    )
    await computer_observe(ctx, mode="ui_tree")

    out = await computer_act(
        ctx,
        [{"op": "click", "ref": "e2"}],
        expect=[{"role": "text", "new_text": "Submitted"}],
        screenshot=True,
    )
    assert isinstance(out, str)
    assert "[SCREENSHOT] saved=" in out
    assert "frame_id=" not in out
    assert "frame-dead" not in out
    assert "checks=verified" in out
    assert "effect=checks_verified" in out
    assert "effect=unknown" not in out
    assert "view_id=none" in out
    assert "[e99]" not in out
    assert "[WARNING]" in out and "re-observe without replaying" in out.lower()
    await computer_close(ctx)


@pytest.mark.parametrize("path_kind", ["op_raises_error", "op_raises_takeover", "preflight_stale_ref", "normal_return"])
async def test_release_failure_surfaces_cleanup_warning_across_error_preflight_and_normal_paths(
    tmp_path: Path, path_kind: str
) -> None:
    """All post-action outcomes (raised ComputerError, human_takeover, preflight stale_ref, and normal return)
    must surface the held-input release failure & helper invalidation while preserving the original error code.
    """

    class _ReleaseFailsDriver(FakeDriver):
        async def act(
            self,
            steps: Sequence[p.NormalizedStep],
            *,
            block_system_input: bool = False,
            track_refs: tuple[str, ...] = (),
            require_full_refresh: bool = False,
        ) -> p.ActionOutcome:
            if path_kind == "op_raises_error":
                raise p.ComputerError("blocked", "Action blocked by native policy.")
            if path_kind == "op_raises_takeover":
                raise p.ComputerError("human_takeover", "Physical mouse moved.")
            if path_kind == "preflight_stale_ref":
                return p.ActionOutcome(
                    state=replace(self._state, view_id="post-stale"),
                    steps=(
                        p.StepReport(1, "click", "error", target="e2", detail="Ref expired.", error_code="stale_ref"),
                    ),
                    stop_reason="step_failed",
                    total_steps=1,
                )
            res = await super().act(
                steps,
                block_system_input=block_system_input,
                track_refs=track_refs,
                require_full_refresh=require_full_refresh,
            )
            return replace(res, state=replace(res.state, view_id="post-ok"))

        async def release_held_inputs(self) -> None:
            raise p.ComputerError("unavailable", "simulated release timeout")

    drv = _ReleaseFailsDriver()
    drv._state = replace(drv._state, target_window_id="w:1001", view_id="v1")
    cfg = ComputerConfig(lease_dir=str(tmp_path / f"lease-p3-{path_kind}"), session_idle_seconds=0.0)
    configure_driver_factory(lambda *_: drv, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_id=f"s-p3-{path_kind}",
        invocation_type="turn",
    )
    await computer_observe(ctx, mode="ui_tree")

    if path_kind == "op_raises_error":
        with pytest.raises(ToolError) as err:
            await computer_act(ctx, [{"op": "click", "ref": "e2"}])
        assert err.value.code == "blocked"
        assert "Action blocked by native policy." in str(err.value)
        assert "Failed to confirm held-input release" in str(err.value)
        assert "helper is being restarted" in str(err.value)
    elif path_kind == "op_raises_takeover":
        with pytest.raises(ToolError) as err:
            await computer_act(ctx, [{"op": "click", "ref": "e2"}])
        assert err.value.code == "human_takeover"
        assert "End this turn now." in str(err.value)
        assert "Failed to confirm held-input release" in str(err.value)
        assert "helper is being restarted" in str(err.value)
    elif path_kind == "preflight_stale_ref":
        with pytest.raises(ToolError) as err:
            await computer_act(ctx, [{"op": "click", "ref": "e2"}])
        assert err.value.code == "stale_ref"
        assert "click rejected." in str(err.value)
        assert "Failed to confirm held-input release" in str(err.value)
        assert "helper is being restarted" in str(err.value)
    else:
        out = await computer_act(ctx, [{"op": "click", "ref": "e2"}])
        assert isinstance(out, str)
        assert "[WARNING]" in out
        assert "Failed to confirm held-input release" in out
        assert "helper is being restarted" in out
        assert "view_id=none" in out
        assert "view_id=post-ok" not in out

    for _ in range(50):
        if not drv.is_open:
            break
        await asyncio.sleep(0.02)
    assert not drv.is_open
    await computer_close(ctx)


@pytest.mark.parametrize(
    "case", ["long_blocked", "long_unavailable_rewrap", "long_timeout_rewrap", "long_preflight_rewrap"]
)
async def test_long_errors_and_rewraps_preserve_cleanup_warning_within_budget(tmp_path: Path, case: str) -> None:
    """Long (>500 chars) ComputerError and adapter re-wraps must preserve the full cleanup_warning within 400 chars."""
    long_detail = "X" * 520
    expected_warn = "Failed to confirm held-input release; helper is being restarted. Re-observe without replaying."

    class _LongErrorReleaseFailsDriver(FakeDriver):
        async def act(
            self,
            steps: Sequence[p.NormalizedStep],
            *,
            block_system_input: bool = False,
            track_refs: tuple[str, ...] = (),
            require_full_refresh: bool = False,
        ) -> p.ActionOutcome:
            if case == "long_blocked":
                raise p.ComputerError("blocked", f"Policy detail: {long_detail}")
            if case == "long_unavailable_rewrap":
                raise p.ComputerError("unavailable", f"Driver failure: {long_detail}")
            if case == "long_timeout_rewrap":
                raise p.ComputerError("timeout", f"Step timed out: {long_detail}")
            return p.ActionOutcome(
                state=replace(self._state, view_id="post-stale"),
                steps=(p.StepReport(1, "click", "error", target="e2", detail=long_detail, error_code="stale_ref"),),
                stop_reason="step_failed",
                total_steps=1,
            )

        async def release_held_inputs(self) -> None:
            raise p.ComputerError("unavailable", "simulated release failure")

    drv = _LongErrorReleaseFailsDriver()
    drv._state = replace(drv._state, target_window_id="w:1001", view_id="v1")
    configure_driver_factory(
        lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / f"lease-{case}"), session_idle_seconds=0.0)
    )
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=f"s-{case}", invocation_type="turn")
    await computer_observe(ctx, mode="ui_tree")

    with pytest.raises(ToolError) as err:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}])
    msg = str(err.value)
    assert len(msg) <= 400, f"ToolError exceeded 400 chars ({len(msg)}): {msg!r}"
    assert expected_warn in msg
    assert msg.count(expected_warn) == 1
    if case == "long_blocked":
        assert err.value.code == "blocked"
    elif case == "long_unavailable_rewrap":
        assert err.value.code == "unavailable" and msg.startswith("Effects may be unknown.")
    elif case == "long_timeout_rewrap":
        assert err.value.code == "timeout" and msg.startswith("Effects may be unknown.")
    else:
        assert err.value.code == "stale_ref" and msg.startswith("click rejected.")
    await computer_close(ctx)


@pytest.mark.parametrize("action", ["read", "write"])
async def test_clipboard_post_op_disconnect_warns_and_preserves_result(
    tmp_path: Path, action: p.ClipboardAction
) -> None:
    """ClipboardOutcome read/write post-op disconnect must emit [WARNING] while preserving clipboard output."""

    class _DisconnectAfterClipboardDriver(FakeDriver):
        async def clipboard(self, *, action: p.ClipboardAction, text: str = "") -> p.ClipboardOutcome:
            outcome = await super().clipboard(action=action, text=text)
            self._open = False
            if self._on_disconnect is not None:
                self._on_disconnect()
            return outcome

    drv = _DisconnectAfterClipboardDriver()
    drv.clipboard_text = "preserved clipboard body"
    configure_driver_factory(
        lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / f"lease-clip-{action}"), session_idle_seconds=0.0)
    )
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id=f"s-clip-{action}", invocation_type="turn"
    )

    out = await computer_clipboard(ctx, action=action, text="hello clip" if action == "write" else "")
    assert "[WARNING]" in out and "disconnected" in out.lower()
    if action == "read":
        assert "[CLIPBOARD] action=read" in out and "preserved clipboard body" in out
    else:
        assert "[CLIPBOARD] action=write chars=10" in out
    assert not drv.is_open
    await computer_close(ctx)


async def test_local_refresh_rejected_for_expect_and_full_refresh_requested(tmp_path: Path) -> None:
    """local_refresh baseline blocks expect pre-dispatch (0 calls); expect/checkpoint sets require_full_refresh=True."""

    class _RefreshDriver(FakeDriver):
        return_local_after = False

        async def act(
            self,
            steps: Sequence[p.NormalizedStep],
            *,
            block_system_input: bool = False,
            track_refs: tuple[str, ...] = (),
            require_full_refresh: bool = False,
        ) -> p.ActionOutcome:
            res = await super().act(
                steps,
                block_system_input=block_system_input,
                track_refs=track_refs,
                require_full_refresh=require_full_refresh,
            )
            receipt = p.UiElement("e99", "text", "Submitted 77", bounds=p.Bounds(10, 20, 120, 24), window_id="w:1001")
            state = replace(
                res.state,
                target_window_id="w:1001",
                elements=(*res.state.elements, receipt),
                refresh="local:1/3 events=1" if self.return_local_after else "full:3",
                local_refresh=self.return_local_after,
            )
            return replace(res, state=state)

    drv = _RefreshDriver()
    drv._state = replace(drv._state, target_window_id="w:1001", view_id="v1")
    configure_driver_factory(
        lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / "lease-lr"), session_idle_seconds=0.0)
    )
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id="s-lr", invocation_type="turn")
    await computer_list_apps(ctx)

    # 1. Baseline marked local_refresh=True rejects expect pre-dispatch with 0 driver calls.
    drv._state = replace(drv._state, local_refresh=True, refresh="local:1/2 events=1")
    with pytest.raises(ToolError) as blocked:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}], expect=[{"role": "text", "new_text": "Submitted"}])
    assert blocked.value.code == "blocked"
    assert len(drv.act_calls) == 0

    # 2. Full baseline: act without expect/checkpoint sends require_full_refresh=False;
    #    act with expect or checkpoint sends require_full_refresh=True.
    drv._state = replace(drv._state, local_refresh=False, refresh="full:2", view_id="v1")
    await computer_act(ctx, [{"op": "click", "ref": "e2"}])
    assert drv.act_require_full_refresh[-1] is False

    verified_out = await computer_act(
        ctx, [{"op": "click", "ref": "e2"}], expect=[{"role": "text", "new_text": "Submitted"}]
    )
    assert drv.act_require_full_refresh[-1] is True
    assert "checks=verified" in verified_out and "effect=checks_verified" in verified_out

    await computer_act(ctx, [{"op": "click", "ref": "e2"}], checkpoint="Ready", view_id="v1")
    assert drv.act_require_full_refresh[-1] is True

    # 3. If a driver still returns local_refresh=True after act, verify_outcome refuses to verify.
    drv.return_local_after = True
    unverified_out = await computer_act(
        ctx, [{"op": "click", "ref": "e2"}], expect=[{"role": "text", "new_text": "Submitted"}]
    )
    assert "checks=unavailable" in unverified_out and "effect=unknown" in unverified_out
    assert "checks_verified" not in unverified_out
    await computer_close(ctx)


@pytest.mark.parametrize("refuse_close", [False, True])
async def test_action_followup_screenshot_timeout_preserves_result_and_cleanup_lease_status(
    tmp_path: Path, refuse_close: bool
) -> None:
    """When computer_act(..., screenshot=True) follow-up screenshot hits op_timeout, preserve completed [RESULT],
    emit follow-up screenshot unavailable [WARNING], AND emit [WARNING] with timeout + held-input release unconfirmed
    + accurate shutdown/lease status (both clean close and unsettled close).
    """
    from icode_computer_use.lease import DesktopLease

    class _FollowupTimeoutDriver(FakeDriver):
        def __init__(self) -> None:
            super().__init__(fail_close=refuse_close, refuse_terminate=refuse_close)
            self.explicit_release_calls = 0

        async def observe(self, request: p.ObserveRequest) -> p.ObserveOutcome:
            if request.mode == "screenshot":
                await asyncio.Event().wait()
            self._state = replace(self._state, target_window_id="w:1001", view_id="v1")
            return await super().observe(request)

        async def act(
            self,
            steps: Sequence[p.NormalizedStep],
            *,
            block_system_input: bool = False,
            track_refs: tuple[str, ...] = (),
            require_full_refresh: bool = False,
        ) -> p.ActionOutcome:
            res = await super().act(
                steps,
                block_system_input=block_system_input,
                track_refs=track_refs,
                require_full_refresh=require_full_refresh,
            )
            return replace(res, state=replace(res.state, target_window_id="w:1001", view_id="v2"))

        async def app(
            self, *, action: p.AppAction, app_id: str = "", window_id: str = "", app_name: str = ""
        ) -> p.ActionOutcome:
            self._require_open()
            return p.ActionOutcome(state=replace(self._state, target_window_id="w:1001", view_id="v2"))

        async def release_held_inputs(self) -> None:
            self.explicit_release_calls += 1
            await super().release_held_inputs()

    drv = _FollowupTimeoutDriver()
    lease_dir = tmp_path / f"lease-shot-to-{refuse_close}"
    cfg = ComputerConfig(
        lease_dir=str(lease_dir),
        session_idle_seconds=0.0,
        op_timeout=0.12,
        close_timeout=0.12,
    )
    configure_driver_factory(lambda *_: drv, cfg)
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_data_dir=tmp_path / "session",
        session_id=f"s-shot-to-{refuse_close}",
        invocation_type="turn",
    )

    try:
        await computer_observe(ctx, mode="ui_tree")
        out = await computer_act(ctx, [{"op": "click", "ref": "e2"}], screenshot=True)
        assert isinstance(out, str)
        assert "[RESULT] batch_complete=true ok=1/1" in out
        assert "1/1 ok click e2" in out
        assert "[SCREENSHOT]" not in out
        assert "view_id=none" in out
        assert "[e2]" not in out
        assert "[WARNING] Follow-up screenshot unavailable." in out
        assert drv.explicit_release_calls == 0

        warn_lines = [line for line in out.splitlines() if line.startswith("[WARNING]")]
        assert len(warn_lines) == 2, f"Expected 2 [WARNING] lines, got {warn_lines!r}"
        timeout_warn = warn_lines[1]
        assert "timed out" in timeout_warn.lower()
        assert "held-input release unconfirmed" in timeout_warn.lower()
        assert "Effects may be unknown" not in timeout_warn

        contender = DesktopLease(lease_dir)
        if refuse_close:
            assert (
                "helper shutdown is still settling; desktop remains reserved until exit is confirmed." in timeout_warn
            )
            assert drv.is_open is True
            with pytest.raises(p.ComputerError) as busy:
                contender.acquire("contender-while-unsettled")
            assert busy.value.code == "lease_busy"
            drv._refuse_terminate = False
            with pytest.raises(ToolError, match="without confirming clean shutdown/input release"):
                await computer_close(ctx)
            assert drv.is_open is False
        else:
            assert "helper was closed and desktop lease released." in timeout_warn
            assert drv.is_open is False

        contender.acquire("contender-after-close")
        assert contender.held
        contender.release()

        # computer_app(..., screenshot=True) follow-up timeout also preserves timeout + lease status (without held-input note).
        if not refuse_close:
            app_drv = _FollowupTimeoutDriver()
            configure_driver_factory(lambda *_: app_drv, cfg)
            app_out = await computer_app(ctx, action="focus", window_id="w:1001", screenshot=True)
            assert isinstance(app_out, str)
            app_warns = [line for line in app_out.splitlines() if line.startswith("[WARNING]")]
            assert len(app_warns) == 2, f"Expected 2 [WARNING] lines for computer_app, got {app_warns!r}"
            assert "Follow-up screenshot unavailable" in app_warns[0]
            assert "timed out" in app_warns[1].lower()
            assert "held-input release unconfirmed" not in app_warns[1].lower()
            assert "helper was closed and desktop lease released." in app_warns[1]
            assert not app_drv.is_open
    finally:
        drv._refuse_terminate = False
        await computer_close(ctx)


@pytest.mark.parametrize("operation", ["observe", "app"])
async def test_final_disconnect_keeps_image_but_retires_interaction_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    from icode_computer_use import adapter
    from icode_computer_use.runtime import ComputerRegistry

    class Driver(FakeDriver):
        async def app(self, *, action, app_id="", window_id="", app_name=""):
            return p.ActionOutcome(state=self._state)

    drv = Driver()
    drv._state = replace(
        drv._state,
        target_window_id="w:1001",
        elements=(),
        input_mode="uia+hid",
        capabilities=("targeted_hid", "continuous_capture"),
        frame=p.Frame("obsolete", p.Bounds(120, 200, 1, 1), 1),
    )
    configure_driver_factory(
        lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / "lease"), session_idle_seconds=0.0)
    )
    ctx = ToolContext.for_testing(tmp_path, data_dir=tmp_path / "data", session_id=operation, invocation_type="turn")
    settle = ComputerRegistry._settle

    def disconnect(registry, slot, instance):
        drv._open = False
        return settle(registry, slot, instance)

    monkeypatch.setattr(ComputerRegistry, "_settle", disconnect)
    try:
        if operation == "observe":
            out = await computer_observe(ctx, mode="screenshot", window_id="w:1001")
        else:
            out = await computer_app(ctx, action="focus", window_id="w:1001", screenshot=True)
        assert "[SCREENSHOT] saved=" in out and "[WARNING]" in out
        assert "frame_id=" not in out and "obsolete" not in out
        assert adapter.registry.peek_state(adapter._owner(ctx).key) is None
    finally:
        await computer_close(ctx)


@pytest.mark.parametrize("code", ["bad_request", "blocked", "elevated_target", "stale_ref"])
async def test_takeover_supersedes_initial_rejection(tmp_path: Path, code: str) -> None:
    calls = []

    class _UncertainTakeoverDriver(FakeDriver):
        async def act(self, steps: object, **kwargs: object) -> p.ActionOutcome:
            calls.append(steps)
            return p.ActionOutcome(
                state=self._state,
                steps=(
                    p.StepReport(
                        1,
                        "type",
                        "error",
                        detail="Original refusal",
                        error_code=code,
                    ),
                ),
                stop_reason="human_takeover",
                total_steps=1,
            )

    drv = _UncertainTakeoverDriver()
    configure_driver_factory(lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / "lease-ut")))
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id="s-ut", invocation_type="turn", invocation_id="turn-ut"
    )
    out = await computer_act(ctx, [{"op": "type", "ref": "e1", "text": "hello"}])
    assert (
        "Original refusal" in out and "retrying" not in out and "human_takeover" in out and "End this turn now" in out
    )
    with pytest.raises(ToolError) as blocked:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}])
    assert blocked.value.code == "human_takeover"
    assert len(calls) == 1
    await computer_close(ctx)


@pytest.mark.parametrize("focus_code", ["human_takeover", "unavailable"])
async def test_focus_takeover_blocks_clipboard_and_wait_while_unavailable_does_not_latch(
    tmp_path: Path, focus_code: p.ErrorCode
) -> None:
    clipboard_calls = 0
    wait_calls = 0

    class _FocusOutcomeDriver(FakeDriver):
        async def app(
            self, *, action: p.AppAction, app_id: str = "", window_id: str = "", app_name: str = ""
        ) -> p.ActionOutcome:
            if focus_code == "human_takeover":
                raise p.ComputerError("human_takeover", "User input detected during focus.")
            raise p.ComputerError("unavailable", "Cannot verify desktop user input state.")

        async def clipboard(self, *, action: p.ClipboardAction, text: str = "") -> p.ClipboardOutcome:
            nonlocal clipboard_calls
            clipboard_calls += 1
            return await super().clipboard(action=action, text=text)

        async def wait(self, request: p.WaitRequest) -> p.ActionOutcome:
            nonlocal wait_calls
            wait_calls += 1
            return await super().wait(request)

    drv = _FocusOutcomeDriver()
    configure_driver_factory(lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / f"lease-{focus_code}")))
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_id=f"s-focus-{focus_code}",
        invocation_type="turn",
        invocation_id=f"turn-{focus_code}",
    )
    with pytest.raises(ToolError) as focus:
        await computer_app(ctx, action="focus", window_id="w:1001")
    assert focus.value.code == focus_code

    if focus_code == "human_takeover":
        with pytest.raises(ToolError) as clip:
            await computer_clipboard(ctx, action="write", text="blocked")
        with pytest.raises(ToolError) as wait:
            await computer_wait(ctx, until="delay", timeout_ms=100)
        assert clip.value.code == wait.value.code == "human_takeover"
        assert clipboard_calls == 0 and wait_calls == 0
    else:
        assert "action=write" in await computer_clipboard(ctx, action="write", text="allowed")
        assert clipboard_calls == 1
    await computer_close(ctx)


async def test_partial_send_detail_and_sampling_warning_both_reach_host(tmp_path: Path) -> None:
    partial_detail = "SendInput partially delivered only 2/4 events."
    sampling_warning = "Cannot verify desktop user input baseline or live input state (fail-closed)."

    class _PartialSendDriver(FakeDriver):
        async def act(self, steps: object, **kwargs: object) -> p.ActionOutcome:
            return p.ActionOutcome(
                state=self._state,
                steps=(p.StepReport(1, "type", "uncertain", detail=partial_detail, error_code="unavailable"),),
                stop_reason="step_failed",
                warning=sampling_warning,
                total_steps=1,
            )

    drv = _PartialSendDriver()
    configure_driver_factory(lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / "lease-partial")))
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id="s-partial", invocation_type="turn", invocation_id="turn-p"
    )
    out = await computer_act(ctx, [{"op": "type", "ref": "e1", "text": "XY"}])
    assert isinstance(out, str)
    assert partial_detail in out
    assert sampling_warning in out
    assert "uncertain" in out and "stop=step_failed" in out
    await computer_close(ctx)


async def test_preflight_rejection_preserves_reason_sampling_warning_and_cleanup_warning(tmp_path: Path) -> None:
    rejection = "Action name changed before dispatch."
    sampling_warning = "Cannot verify desktop user input baseline or live input state (fail-closed)."

    class _PreflightWarningDriver(FakeDriver):
        async def act(self, steps: object, **kwargs: object) -> p.ActionOutcome:
            return p.ActionOutcome(
                state=self._state,
                steps=(p.StepReport(1, "click", "error", target="e2", detail=rejection, error_code="blocked"),),
                stop_reason="step_failed",
                warning=sampling_warning,
                total_steps=1,
            )

        async def release_held_inputs(self) -> None:
            raise p.ComputerError("unavailable", "simulated release timeout")

    drv = _PreflightWarningDriver()
    configure_driver_factory(lambda *_: drv, ComputerConfig(lease_dir=str(tmp_path / "lease-preflight-warn")))
    ctx = ToolContext.for_testing(
        tmp_path, data_dir=tmp_path / "data", session_id="s-pw", invocation_type="turn", invocation_id="turn-pw"
    )
    with pytest.raises(ToolError) as err:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}])
    msg = str(err.value)
    assert err.value.code == "blocked"
    assert rejection in msg
    assert sampling_warning in msg
    assert "Failed to confirm held-input release" in msg
    await computer_close(ctx)


@pytest.mark.parametrize("with_cleanup_failure", [False, True])
@pytest.mark.parametrize(
    "title_kind",
    ["normal", "long_ascii", "myanmar_combining"],
)
async def test_preflight_long_window_title_preserves_sampling_and_cleanup_warnings(
    tmp_path: Path, with_cleanup_failure: bool, title_kind: str
) -> None:
    if title_kind == "normal":
        rejection = 'Target window is elevated (Windows UIPI blocks automation): "Task Manager".'
    elif title_kind == "myanmar_combining":
        # Even if a debug-escaped Myanmar combining-mark title expands to ~400 chars, putting the
        # elevation reason first ensures egress truncation clips the title, never the reason or warnings.
        myanmar = "မြန်မာနိုင်ငံ စီးပွားရေးဖွံ့ဖြိုးတိုးတက်မှုနှင့် နိုင်ငံခြားရင်းနှီးမြှုပ်နှံမှု"
        rejection = f"Target window is elevated (Windows UIPI blocks automation): {myanmar!a}."
    else:
        title_len = 240 if with_cleanup_failure else 340
        rejection = f"Target window is elevated (Windows UIPI blocks automation): {'T' * title_len!r}."
    sampling_warning = "Cannot verify desktop user input baseline or live input state (fail-closed)."

    class _LongTitlePreflightDriver(FakeDriver):
        async def act(self, steps: object, **kwargs: object) -> p.ActionOutcome:
            return p.ActionOutcome(
                state=self._state,
                steps=(p.StepReport(1, "click", "error", target="e2", detail=rejection, error_code="elevated_target"),),
                stop_reason="elevated_target",
                warning=sampling_warning,
                total_steps=1,
            )

        async def release_held_inputs(self) -> None:
            if with_cleanup_failure:
                raise p.ComputerError("unavailable", "simulated release timeout")

    drv = _LongTitlePreflightDriver()
    configure_driver_factory(
        lambda *_: drv,
        ComputerConfig(lease_dir=str(tmp_path / f"lease-long-title-{title_kind}-{with_cleanup_failure}")),
    )
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_id=f"s-lt-{title_kind}-{with_cleanup_failure}",
        invocation_type="turn",
        invocation_id=f"turn-lt-{title_kind}-{with_cleanup_failure}",
    )
    with pytest.raises(ToolError) as err:
        await computer_act(ctx, [{"op": "click", "ref": "e2"}])
    msg = str(err.value)
    assert err.value.code == "elevated_target"
    assert len(msg) <= 400
    assert "is elevated (Windows UIPI blocks automation)" in msg
    assert sampling_warning in msg
    assert msg.count(sampling_warning) == 1
    if with_cleanup_failure:
        assert "Failed to confirm held-input release" in msg
    await computer_close(ctx)


@pytest.mark.parametrize("explicit_empty_new_name", [True, False])
async def test_empty_new_field_name_never_dispatches_write_to_new_reference_field(
    tmp_path: Path, explicit_empty_new_name: bool
) -> None:
    """Neither explicit new_name='' nor omitted new_name with expect name='' may write to a new Reference edit."""

    class _DraftWindowDriver(FakeDriver):
        def __init__(self) -> None:
            super().__init__()
            win = p.WindowInfo(
                window_id="w:1001",
                pid=42,
                title="Form",
                app_id="demo",
                process_name="demo.exe",
                is_active=True,
                bounds=p.Bounds(0, 0, 800, 600),
            )
            self._state = p.DesktopState(
                platform="windows",
                permission_ok=True,
                active_window=win,
                target_window_id="w:1001",
                view_id="v1",
                windows=(win,),
                elements=(
                    p.UiElement("e1", "button", "Prepare", patterns=("invoke",), window_id="w:1001"),
                    p.UiElement("e2", "edit", "Draft", patterns=("value",), window_id="w:1001"),
                ),
                capabilities=("checkpoint", "isolated_probe", "match_role", "live_guard", "new_field", "ref_check"),
            )

    drv = _DraftWindowDriver()
    configure_driver_factory(
        lambda *_: drv,
        ComputerConfig(lease_dir=str(tmp_path / f"lease-empty-name-{explicit_empty_new_name}")),
    )
    ctx = ToolContext.for_testing(
        tmp_path,
        data_dir=tmp_path / "data",
        session_id=f"s-en-{explicit_empty_new_name}",
        invocation_type="turn",
        invocation_id=f"turn-en-{explicit_empty_new_name}",
    )
    await computer_observe(ctx, window_id="w:1001", mode="ui_tree")
    write_step: p.ActionStep = {"op": "type", "new_role": "edit", "clear": True, "text": "A12"}
    if explicit_empty_new_name:
        write_step["new_name"] = ""
    with pytest.raises(ToolError) as err:
        await computer_act(
            ctx,
            steps=[{"op": "click", "ref": "e1"}, write_step],
            checkpoint="Ready",
            expect=[{"role": "edit", "name": "", "value": "A12"}],
        )
    assert err.value.code == ("bad_request" if explicit_empty_new_name else "blocked")
    assert drv.act_calls == []
    await computer_close(ctx)
