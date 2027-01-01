# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Desktop-free regression cases for visual input and action evidence."""

from __future__ import annotations

import io
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from icode_computer_use import protocol as p
from icode_computer_use.egress import render_action_outcome, render_state_header
from icode_computer_use.helper._wire import (
    decode_screenshot_sync,
    observe_params,
    parse_app,
    parse_capabilities,
    prepare_batch,
)
from icode_computer_use.helper.process import spawn_helper
from icode_computer_use.policy import ComputerConfig, check_steps_policy
from icode_computer_use.stages import prepare_actions


def test_dispatch_does_not_claim_a_receipt() -> None:
    action = p.ActionOutcome(p.DesktopState(), (p.StepReport(1, "click", "ok"),), total_steps=1)
    text = render_action_outcome(action, 1500)
    assert "ok=1/1" in text and "effect=unverified" in text and "Do not replay" in text
    assert "effect=checks_verified" in render_action_outcome(replace(action, checks=("verified",)), 1500)
    for result in (
        replace(action, checks=("missing",)),
        replace(action, warning="Incomplete"),
        replace(action, stop_reason="step_failed"),
    ):
        assert "effect=unknown" in render_action_outcome(result, 1500)


def test_no_controls_and_unknown_foreground_have_specific_recovery() -> None:
    state = p.DesktopState(
        elements=(p.UiElement("e1", "control", "Canvas", bounds=p.Bounds(1919, 1007, 2, 2)),),
        target_window_id="w1",
        input_mode="uia+hid",
        capabilities=("targeted_hid",),
    )
    header = render_state_header(state)
    assert "screenshot=true" not in header and "computer_observe" in header
    modern = replace(state, capabilities=(*state.capabilities, "continuous_capture"))
    assert "screenshot=true" in render_state_header(modern)
    assert "focus_required" in header and "no_actionable_refs" in header
    assert "focus_required" not in render_state_header(replace(state, input_mode="uia_only"))
    assert "no_actionable_refs" not in render_state_header(replace(state, truncated_elements=2))
    assert "no_actionable_refs" not in render_state_header(
        replace(state, elements=(p.UiElement("e1", "button", "OK", patterns=("invoke",)),))
    )


def test_focus_requires_confirmation_even_on_legacy_replies() -> None:
    state = _state()
    assert parse_app({}, state, "focus", "w1").batch_complete
    assert parse_app(
        {},
        replace(
            state, target_window_id="w:1a:2b:3c", active_window=replace(state.active_window, window_id="w:1a:2b:3c")
        ),  # type: ignore[arg-type]
        "focus",
        "W:1A:2B:3C",
    ).batch_complete
    assert parse_app({"warning": "slow"}, state, "restore", "w1").warning == "slow"
    for reply, observed, target in [
        ({"warning": "Focus unavailable"}, state, "w1"),
        ({}, replace(state, active_window=None), "w1"),
        ({}, state, "w2"),
        ({}, replace(state, target_window_id="w2"), ""),
    ]:
        with pytest.raises(p.ComputerError, match="ask the user") as error:
            parse_app(reply, observed, "focus", target)
        assert error.value.code == "occluded"


def test_old_helpers_do_not_silently_ignore_target_identity() -> None:
    steps = p.validate_steps([{"op": "click", "x": 20, "y": 10, "window_id": "w1"}])
    with pytest.raises(p.ComputerError, match="Upgrade"):
        prepare_batch(steps, "", ())
    caps = parse_capabilities({"protocol_version": 2, "capabilities": ["targeted_hid"]})
    assert caps == ("targeted_hid",)
    assert prepare_batch(steps, "", caps)[0]["window_id"] == "w1"


def test_real_pipe_buffers_replies_and_preserves_line_boundaries(tmp_path: Path) -> None:
    code = "import sys; out=sys.stdout.buffer; out.write(b'x'*820000 + b'\\nnext\\n'); out.flush()"
    child = spawn_helper([sys.executable, "-B", "-c", code], log_path=tmp_path / "worker.log")
    try:
        assert isinstance(child.stdout, io.BufferedReader)
        assert isinstance(child.stdin, io.FileIO)
        assert child.stdout.readline(900000) == b"x" * 820000 + b"\n"
        assert child.stdout.readline(10) == b"next\n"
        assert child.stdout.readline(10) == b""
    finally:
        child.terminate_tree_sync(timeout=3)
        child.close_stdout()
    assert not child.alive


def _state() -> p.DesktopState:
    window = p.WindowInfo("w1", "canvas", 42, "Test chat", is_active=True)
    return p.DesktopState(
        target_window_id="w1",
        active_window=window,
        input_mode="uia+hid",
        frame=p.Frame("full", p.Bounds(-11, -11, 1942, 1030), 1),
        capabilities=("targeted_hid", "region", "keyboard_focus"),
    )


def _plan(state: p.DesktopState, step: p.ActionStep, frame_id: str = "") -> p.NormalizedStep:
    steps = p.validate_steps([step])
    return prepare_actions(steps, state, ComputerConfig(), (), (), "", frame_id).steps[0]


def test_frame_coordinates_and_2x_region_match_physical_screen_pixels() -> None:
    state = _state()
    step = _plan(state, {"op": "click", "x": 1859, "y": 967}, "full")
    assert (step.window_id, step.x, step.y) == ("w1", 1848, 956)
    crop = replace(state, frame=p.Frame("crop", p.Bounds(1789, 889, 260, 240), 2))
    drag = _plan(crop, {"op": "drag", "x": 119, "y": 135, "to_x": 0, "to_y": 0}, "crop")
    assert (drag.x, drag.y, drag.to_x, drag.to_y) == (1848, 956, 1789, 889)
    screen = _plan(state, {"op": "click", "x": 1848, "y": 956})
    assert screen == step
    for x in (-1, 1942):
        with pytest.raises(p.ComputerError, match="outside"):
            _plan(state, {"op": "click", "x": x, "y": 100}, "full")
    with pytest.raises(p.ComputerError, match="expired"):
        _plan(crop, {"op": "click", "x": 119, "y": 135}, "full")
    with pytest.raises(p.ComputerError, match="system input"):
        _plan(state, {"op": "click", "ref": "e1"}, "full")


@pytest.mark.parametrize(
    "action",
    [
        {"op": "click", "x": 40, "y": 50},
        {"op": "type", "text": "test"},
        {"op": "press", "key": "Enter"},
        {"op": "scroll", "direction": "down"},
        {"op": "hotkey", "key": "ctrl+c"},
        {"op": "move", "x": 50, "y": 80},
    ],
)
def test_raw_input_binds_only_the_observed_foreground(action: p.ActionStep) -> None:
    state = _state()
    bound = _plan(state, action, "full")
    assert prepare_batch([bound], "", state.capabilities)[0]["window_id"] == "w1"
    with pytest.raises(p.ComputerError):
        check_steps_policy([bound], ComputerConfig(block_system_input=True))
    for stale in [
        replace(state, active_window=None),
        replace(state, target_window_id="w2"),
        replace(state, target_window_id=""),
    ]:
        with pytest.raises(p.ComputerError):
            _plan(stale, action, "full")
    with pytest.raises(p.ComputerError):
        _plan(state, {**action, "window_id": "w2"}, "full")


@pytest.mark.parametrize(
    "action",
    [
        {"op": "type", "text": "draft"},
        {"op": "key", "key": "Enter"},
        {"op": "press", "key": "return"},
        {"op": "hotkey", "key": "Ctrl + Enter"},
        {"op": "hotkey", "key": "ctrl+return"},
        {"op": "hotkey", "key": "ctrl+v"},
        {"op": "press", "key": "backspace"},
        {"op": "key", "key": "Tab"},
    ],
)
def test_raw_keyboard_input_requires_a_current_frame_and_focus_support(action: p.ActionStep) -> None:
    state = _state()
    with pytest.raises(p.ComputerError) as error:
        _plan(state, action)
    assert error.value.code == "blocked"
    with pytest.raises(p.ComputerError):
        _plan(state, action, "old")
    bound = _plan(state, action, "full")
    for missing in [("targeted_hid",), ("keyboard_focus",)]:
        with pytest.raises(p.ComputerError) as error:
            prepare_batch([bound], "", missing)
        assert error.value.code == "blocked"
    caps = parse_capabilities({"protocol_version": 2, "capabilities": ["targeted_hid", "keyboard_focus"]})
    assert prepare_batch([bound], "", caps)[0]["window_id"] == "w1"


@pytest.mark.parametrize(
    "steps",
    [
        [{"op": "click", "x": 20, "y": 10}, {"op": "type", "text": "draft"}],
        [{"op": "type", "text": "draft"}, {"op": "key", "key": "Enter"}],
        [{"op": "type", "text": "draft"}, {"op": "click", "x": 30, "y": 80}],
        [{"op": "wait", "timeout_ms": 100}, {"op": "hotkey", "key": "ctrl+enter"}],
        [{"op": "press", "key": "Return"}, {"op": "wait", "timeout_ms": 100}],
        [{"op": "click", "x": 20, "y": 10}, {"op": "click", "x": 30, "y": 80}],
    ],
)
def test_visual_batch_rejects_reusing_a_frame_before_dispatch(steps: list[p.ActionStep]) -> None:
    with pytest.raises(p.ComputerError) as error:
        prepare_actions(p.validate_steps(steps), _state(), ComputerConfig(), (), (), "", "full")
    assert error.value.code == "blocked"


def test_screen_coordinates_cannot_bypass_the_single_pointer_action_limit() -> None:
    steps = p.validate_steps([{"op": "click", "x": 1, "y": 2}, {"op": "click", "x": 3, "y": 4}])
    with pytest.raises(p.ComputerError, match="one pointer action"):
        prepare_actions(steps, _state(), ComputerConfig(), (), (), "")


@pytest.mark.parametrize("newline", ["\r", "\n", "\r\n"])
def test_embedded_return_blocked_only_for_raw_typing(newline: str) -> None:
    text = f"first{newline}second"
    with pytest.raises(p.ComputerError) as error:
        _plan(_state(), {"op": "type", "text": text}, "full")
    assert error.value.code == "blocked"

    state = replace(_state(), frame=None, view_id="V", capabilities=())
    steps = p.validate_steps([{"op": "type", "ref": "e1", "text": text, "clear": True}], view_id="V")
    plan = prepare_actions(steps, state, ComputerConfig(block_system_input=True), (), (), "")
    assert prepare_batch(plan.steps, "V", ())[0]["text"] == text


def test_crop_metadata_must_match_the_request() -> None:
    area = p.Bounds(30, 40, 5, 6)
    shot = {"width": 10, "height": 12, "data_base64": "AA=="}
    with pytest.raises(p.ComputerError, match="zoom"):
        decode_screenshot_sync(shot, area)
    with pytest.raises(p.ComputerError, match="size"):
        decode_screenshot_sync({**shot, "zoom": 2, "width": 5}, area)
    assert decode_screenshot_sync({**shot, "zoom": 2}, area).zoom == 2


def test_region_shape_and_capability_are_checked_before_capture() -> None:
    for args in ([-1, 0, 1, 2], [True, 0, 1, 2], [0, 0, 1], [0, 0, 1, 0], [0, 0, 8193, 1]):
        with pytest.raises(p.ComputerError):
            p.validate_observe_request("screenshot", "", "w1", 4, 30, 500, args)
    with pytest.raises(p.ComputerError):
        p.validate_observe_request("both", "canvas", "", 4, 30, 500, [5, 5, 30, 30])
    request = p.validate_observe_request("screenshot", "", "w1", 4, 30, 500, [10, 12, 16, 20])
    with pytest.raises(p.ComputerError):
        observe_params(request, ())
    assert observe_params(request, ("region",))["region"] == {"x": 10, "y": 12, "width": 16, "height": 20}


@pytest.mark.parametrize(
    "hello",
    [
        {"protocol_version": 3, "capabilities": ["targeted_hid"]},
        {"protocol_version": 2, "capabilities": "region"},
        {"protocol_version": 2, "capabilities": [1]},
    ],
)
def test_unknown_or_malformed_protocol_is_not_legacy(hello: dict[str, object]) -> None:
    with pytest.raises(p.ComputerError):
        parse_capabilities(hello)


def test_only_linked_capture_requires_continuous_monitoring() -> None:
    single = p.ObserveRequest("screenshot", window_id="w:1")
    linked = replace(single, follow_up=True)
    assert "follow_up" not in observe_params(single, ())
    with pytest.raises(p.ComputerError, match="Upgrade the helper"):
        observe_params(linked, ("targeted_hid",))
    features = parse_capabilities({"protocol_version": 2, "capabilities": ["continuous_capture"]})
    assert observe_params(linked, features)["follow_up"] is True
