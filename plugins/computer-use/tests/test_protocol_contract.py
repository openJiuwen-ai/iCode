# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Protocol & schema contract tests: 7 tools, 0 anyOf, pure-scalar ActionStep, zero chrys leaks, tokenizer parity."""

from __future__ import annotations

import ast
import typing
from importlib.util import resolve_name
from pathlib import Path

import pytest
from icode_computer_use import extension
from icode_computer_use.egress import token_units
from icode_computer_use.protocol import (
    ActionStep,
    ComputerError,
    validate_observe_request,
    validate_steps,
    validate_wait_request,
)

SRC_DIR = Path(__file__).resolve().parents[1] / "bundle" / "icode_computer_use"


def test_extension_declares_exact_seven_tools_one_context_zero_hooks() -> None:
    tool_names = [t.name for t in extension.tools]
    assert tool_names == [
        "computer_list_apps",
        "computer_observe",
        "computer_act",
        "computer_app",
        "computer_clipboard",
        "computer_wait",
        "computer_close",
    ]
    assert [c.name for c in extension.contexts] == ["computer_state"]
    assert extension.before_tool_hooks == ()
    assert extension.after_tool_hooks == ()


def test_action_step_is_pure_scalar_with_zero_anyof() -> None:
    """Pin 0 anyOf / nested unions on ActionStep so every model provider generates clean tool calls."""
    hints = typing.get_type_hints(ActionStep)
    for field_name, hint in hints.items():
        origin = typing.get_origin(hint)
        if origin is typing.Required:
            hint = typing.get_args(hint)[0]
            origin = typing.get_origin(hint)
        assert origin not in {typing.Union}, f"ActionStep.{field_name} must not use Union/anyOf: {hint!r}"
        if origin is typing.Literal:
            assert all(isinstance(v, str) for v in typing.get_args(hint))
        else:
            assert hint in {str, int, float, bool}, f"ActionStep.{field_name} must be scalar, got {hint!r}"


def test_only_adapter_imports_chrys_and_no_file_exceeds_600_lines() -> None:
    for py_file in sorted(SRC_DIR.rglob("*.py")):
        source = py_file.read_text(encoding="utf-8")
        line_count = len(source.splitlines())
        assert line_count <= 600, f"{py_file.name} has {line_count} lines (> 600 structural limit)"
        tree = ast.parse(source, filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "chrys" or alias.name.startswith("chrys."):
                        assert py_file.name == "adapter.py", f"Forbidden chrys import in {py_file}"
            elif (
                isinstance(node, ast.ImportFrom)
                and node.module
                and (node.module == "chrys" or node.module.startswith("chrys."))
            ):
                assert py_file.name == "adapter.py", f"Forbidden chrys import in {py_file}"


def test_validate_steps_rejects_malformed_inputs() -> None:
    with pytest.raises(ComputerError):
        validate_steps([])
    with pytest.raises(ComputerError):
        validate_steps([{"op": "click"}])  # needs ref or (x, y)
    with pytest.raises(ComputerError):
        validate_steps([{"op": "click", "x": 10}])  # missing y
    with pytest.raises(ComputerError):
        validate_steps([{"op": "drag", "x": 10, "y": 20}])  # missing to_x/to_y
    with pytest.raises(ComputerError):
        validate_steps([{"op": "hotkey"}])  # missing key
    with pytest.raises(ComputerError):
        validate_steps([{"op": "type", "ref": "e1"}])  # missing text
    with pytest.raises(ComputerError):
        validate_steps([{"op": "click", "ref": "not-a-ref"}])
    # Global HID ops MUST reject ref so ref can never bypass foreground policy checks.
    for bad_step in (
        {"op": "key", "key": "enter", "ref": "e1"},
        {"op": "press", "key": "enter", "ref": "e1"},
        {"op": "hotkey", "key": "ctrl+c", "ref": "e1"},
        {"op": "scroll", "direction": "down", "amount": 3, "ref": "e1"},
    ):
        with pytest.raises(ComputerError) as ref_exc:
            validate_steps([bad_step])  # type: ignore[list-item]
        assert ref_exc.value.code == "bad_request", f"Expected ref rejection for {bad_step!r}"

    # Stray coordinates on non-coordinate or ref-targeted steps are ignored instead of failing the batch.
    normalized = validate_steps(
        [
            {"op": "type", "ref": "e2", "text": "hello", "y": 0.0},
            {"op": "hotkey", "key": "ctrl+v", "y": 0.0},
            {"op": "click", "ref": "e4", "x": 0.0},
        ]
    )
    assert all(step.x is None and step.y is None for step in normalized)

    # Embedded NUL in type text MUST fail with bad_request, while falsy text=0 preserves "0".
    with pytest.raises(ComputerError) as nul_exc:
        validate_steps([{"op": "type", "ref": "e1", "text": "a\0b"}])
    assert nul_exc.value.code == "bad_request"
    zero_step = validate_steps([{"op": "type", "ref": "e1", "text": 0}])  # type: ignore[list-item]
    assert zero_step[0].text == "0"

    # Uppercase hex w:... window_id normalizes to lowercase while non-w: synthetic IDs stay untouched.
    obs_win = validate_observe_request("ui_tree", "", "W:1A2B:3C:4D", 4, 20, 500)
    assert obs_win.window_id == "w:1a2b:3c:4d"
    wait_win = validate_wait_request("window", "", "W:1A2B:3C:4D", "", 1000)
    assert wait_win.window_id == "w:1a2b:3c:4d"
    step_win = validate_steps([{"op": "focus", "window_id": "W:1A2B:3C:4D"}])
    assert step_win[0].window_id == "w:1a2b:3c:4d"
    synthetic_win = validate_observe_request("ui_tree", "", "B", 4, 20, 500)
    assert synthetic_win.window_id == "B"


def test_validate_observe_and_wait_requests() -> None:
    obs = validate_observe_request("both", "notepad", "", 99, 500, 99999)
    assert obs.max_depth == 24
    assert obs.max_elements == 300
    assert obs.max_chars == 12000

    with pytest.raises(ComputerError):
        validate_wait_request("window", "", "", "", 1000)
    with pytest.raises(ComputerError):
        validate_wait_request("text", "", "", "", 1000)
    with pytest.raises(ComputerError) as idle_exc:
        validate_wait_request("idle", "", "", "", 1000)
    assert idle_exc.value.code == "bad_request"


def test_egress_token_units_matches_host_mixed_language_tokenizer() -> None:
    """Keep egress token budgeting strictly aligned with iCode's host MixedLanguageTokenizer."""
    from chrys.foundation.text.tokenizer import MixedLanguageTokenizer

    host = MixedLanguageTokenizer()
    samples = [
        "hello world 12345",
        "中文界面按钮点击确认",
        '[STATE] active="微信 - 聊天" [VIEW] [e1] button "发送消息"',
        "mixed 中文 😀 𠀀 text",
    ]
    for sample in samples:
        assert token_units(sample) == host.count_token_units(sample), f"Tokenizer drift on {sample!r}"


def test_observe_egress_states_screen_coords_and_view_image_guidance() -> None:
    from pathlib import Path

    from icode_computer_use.egress import render_observe_outcome
    from icode_computer_use.protocol import (
        DEFAULT_MAX_DEPTH,
        DesktopState,
        ObserveOutcome,
        ScreenshotOutcome,
        UiElement,
    )

    assert DEFAULT_MAX_DEPTH == 14
    outcome = ObserveOutcome(
        state=DesktopState(
            platform="windows",
            elements=(UiElement(ref="e1", role="button", name="Send"),),
        ),
        mode="both",
        screenshot=ScreenshotOutcome(data=b"\x89PNG", width=100, height=80),
    )
    rendered = render_observe_outcome(outcome, 2000, screenshot_path=Path("C:/tmp/shot.png"))
    assert "screen coords" in rendered
    assert "never read_file" in rendered


def test_wait_text_step_validation_and_default_timeout() -> None:
    steps = validate_steps([{"op": "wait_text", "text": "Submitted"}])
    assert steps[0].op == "wait_text"
    assert steps[0].text == "Submitted"
    assert steps[0].timeout_ms == 5000

    with pytest.raises(ComputerError) as empty_exc:
        validate_steps([{"op": "wait_text", "text": "   "}])
    assert empty_exc.value.code == "bad_request"

    with pytest.raises(ComputerError) as ref_exc:
        validate_steps([{"op": "wait_text", "text": "Done", "ref": "e1"}])
    assert ref_exc.value.code == "bad_request"


def test_extension_imports_follow_one_way_layers() -> None:
    # Include lazy imports inside functions. The package facade alone may load the adapter.
    layers = [
        {"protocol", "helper._win32", "helper._posix"},
        {"shutdown"},
        {"verification", "policy", "lease", "egress", "screenshots", "helper._wire"},
        {"helper.process", "stages"},
        {"helper.driver", "setup_cli"},
        {"helper"},
        {"runtime"},
        {"adapter"},
        {""},
    ]
    rank = {name: index for index, layer in enumerate(layers) for name in layer}
    for file in SRC_DIR.rglob("*.py"):
        path = file.relative_to(SRC_DIR).with_suffix("")
        source = ".".join(path.parent.parts if path.name == "__init__" else path.parts)
        assert source in rank, f"Assign {source} to a layer"
        package = ".".join((SRC_DIR.name, *path.parent.parts))
        for node in ast.walk(ast.parse(file.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                targets = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                base = resolve_name("." * node.level + (node.module or ""), package)
                targets = [
                    base + "." + alias.name
                    if (base + "." + alias.name).removeprefix(SRC_DIR.name + ".") in rank
                    else base
                    for alias in node.names
                ]
            else:
                continue
            for target in targets:
                if target == SRC_DIR.name or target.startswith(SRC_DIR.name + "."):
                    dest = target[len(SRC_DIR.name) :].lstrip(".")
                    assert rank[source] > rank[dest], f"Forbidden dependency {source} -> {dest}"
