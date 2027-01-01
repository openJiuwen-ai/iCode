# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for pure policy decisions: config snapshot, owner resolution, blocked apps/hotkeys, honest routing."""

from __future__ import annotations

import pytest
from icode_computer_use.policy import (
    TOOL_SPECS,
    ComputerConfig,
    canonicalize_hotkey,
    check_app_allowed,
    check_steps_policy,
    resolve_owner,
)
from icode_computer_use.protocol import ComputerError, validate_steps


def test_config_from_env_parses_knobs_and_respects_allowlist_override() -> None:
    cfg = ComputerConfig.from_env(
        {
            "ICODE_CUA_SESSION_IDLE_SECONDS": "600",
            "ICODE_CUA_OP_TIMEOUT": "45",
            "ICODE_CUA_BLOCK_SYSTEM_INPUT": "true",
            "ICODE_CUA_ALLOW_ELEVATED": "1",
            "ICODE_CUA_ALLOWED_APPS": "notepad, taskmgr",
            "ICODE_CUA_BLOCKED_APPS": "customvault",
            "ICODE_CUA_BLOCKED_HOTKEYS": "Ctrl+Shift+Q",
        }
    )
    assert cfg.session_idle_seconds == 600.0
    assert cfg.op_timeout == 45.0
    assert cfg.block_system_input is True
    assert cfg.allow_elevated is True
    assert "taskmgr" not in cfg.blocked_apps  # explicitly allowed overrides default block
    assert "customvault" in cfg.blocked_apps
    assert "ctrl+shift+q" in cfg.blocked_hotkeys


def test_resolve_owner_scopes_and_rejects_side_question() -> None:
    cfg = ComputerConfig()
    main = resolve_owner("sess-1", "turn", "t-1", cfg)
    assert main.key == ("sess-1", "session", "")
    assert main.scope == "session"

    sub = resolve_owner("sess-1", "sub_agent", "sub-9", cfg)
    assert sub.key == ("sess-1", "sub_agent", "sub-9")
    assert sub.scope == "invocation"
    assert sub.idle_seconds == cfg.invocation_idle_seconds

    with pytest.raises(ComputerError) as exc:
        resolve_owner("sess-1", "side_question", "sq-1", cfg)
    assert exc.value.code == "unavailable"


def test_blocked_apps_and_allowlist() -> None:
    cfg = ComputerConfig()
    for blocked in (
        "1Password.exe",
        "1password-cli",
        "CredentialUIBroker",
        r"C:\Windows\System32\cmd.exe",
        "powershell",
        "WindowsTerminal.exe",
        "alacritty",
        "wezterm-gui",
    ):
        with pytest.raises(ComputerError) as exc:
            check_app_allowed(blocked, cfg)
        assert exc.value.code == "blocked", f"Expected {blocked!r} to be blocked"

    # Non-blocked apps (including names containing 'sh' like photoshop) MUST NOT false-positive.
    check_app_allowed("notepad.exe", cfg)
    check_app_allowed("photoshop.exe", cfg)

    strict = ComputerConfig(allowed_apps=frozenset({"notepad"}))
    check_app_allowed(r"C:\Windows\System32\notepad.exe", strict)
    for denied in ("calc.exe", r"C:\tmp\evil_notepad.exe", "notepad_clone.exe"):
        with pytest.raises(ComputerError) as exc3:
            check_app_allowed(denied, strict)
        assert exc3.value.code == "blocked", f"Expected {denied!r} to fail exact allowlist"


def test_config_from_env_fails_closed_on_malformed_booleans() -> None:
    cfg = ComputerConfig.from_env(
        {
            "ICODE_CUA_BLOCK_SYSTEM_INPUT": "treu",
            "ICODE_CUA_ALLOW_ELEVATED": "yess",
            "ICODE_CUA_ALLOW_AGENT_HOST": "yess",
        }
    )
    assert cfg.block_system_input is True
    assert cfg.allow_elevated is False
    assert cfg.allow_agent_host is False

    explicit = ComputerConfig.from_env(
        {
            "ICODE_CUA_BLOCK_SYSTEM_INPUT": "false",
            "ICODE_CUA_ALLOW_ELEVATED": "true",
        }
    )
    assert explicit.block_system_input is False
    assert explicit.allow_elevated is True


def test_hotkey_canonicalization_blocks_dangerous_combos() -> None:
    assert canonicalize_hotkey("Alt+Control+Del") == "ctrl+alt+delete"
    for alias in ("cmd+l", "command+l", "win+l", "windows+l", "super+l", "meta+l"):
        assert canonicalize_hotkey(alias) == "meta+l"
    cfg = ComputerConfig()
    for dangerous in (
        "Alt+Ctrl+Del",
        "cmd+l",
        "command+l",
        "win+l",
        "cmd+r",
        "super+r",
        "alt+f4",
        "alt+shift+f4",
        "alt+f4+x",
        "win+shift+l",
        "ctrl+alt+shift+delete",
    ):
        steps = validate_steps([{"op": "hotkey", "key": dangerous}])
        with pytest.raises(ComputerError) as exc:
            check_steps_policy(steps, cfg)
        assert exc.value.code == "blocked", f"Expected {dangerous!r} to be blocked"

    # All 8 input.rs::parse_vk alias pairs canonicalize identically in Python policy.
    alias_cfg = ComputerConfig.from_env(
        {
            "ICODE_CUA_BLOCKED_HOTKEYS": (
                "ctrl+enter,ctrl+backspace,ctrl+pageup,ctrl+pagedown,alt+left,alt+right,alt+up,alt+down"
            )
        }
    )
    for alias_combo, canonical in (
        ("ctrl+return", "ctrl+enter"),
        ("ctrl+bs", "ctrl+backspace"),
        ("ctrl+pgup", "ctrl+pageup"),
        ("ctrl+pgdn", "ctrl+pagedown"),
        ("alt+arrowleft", "alt+left"),
        ("alt+arrowright", "alt+right"),
        ("alt+arrowup", "alt+up"),
        ("alt+arrowdown", "alt+down"),
    ):
        assert canonicalize_hotkey(alias_combo) == canonical
        steps = validate_steps([{"op": "hotkey", "key": alias_combo}])
        with pytest.raises(ComputerError) as exc_alias:
            check_steps_policy(steps, alias_cfg)
        assert exc_alias.value.code == "blocked", f"Expected alias {alias_combo!r} to be blocked"


def test_honest_block_system_input_never_exempts_scroll_or_raw_coords() -> None:
    """Directly prevents DSH's Windows scroll bypass bug."""
    cfg = ComputerConfig(block_system_input=True)

    # Scroll MUST be blocked when system input is disabled.
    with pytest.raises(ComputerError) as exc_scroll:
        check_steps_policy(validate_steps([{"op": "scroll", "direction": "down", "amount": 3}]), cfg)
    assert exc_scroll.value.code == "blocked"

    # Raw coordinate click MUST be blocked.
    with pytest.raises(ComputerError) as exc_xy:
        check_steps_policy(validate_steps([{"op": "click", "x": 100, "y": 200}]), cfg)
    assert exc_xy.value.code == "blocked"

    # Global hotkey MUST be blocked.
    with pytest.raises(ComputerError) as exc_key:
        check_steps_policy(validate_steps([{"op": "hotkey", "key": "ctrl+c"}]), cfg)
    assert exc_key.value.code == "blocked"

    # Semantic UI-ref click/type, wait, and focus ARE permitted.
    ok_steps = validate_steps(
        [
            {"op": "focus", "ref": "e1"},
            {"op": "type", "ref": "e1", "text": "hello"},
            {"op": "click", "ref": "e2"},
            {"op": "wait", "timeout_ms": 100},
            {"op": "wait_text", "text": "Submitted", "timeout_ms": 1000},
        ]
    )
    check_steps_policy(ok_steps, cfg)


def test_scrub_child_env_strips_secrets_and_chrys_vars() -> None:
    from icode_computer_use.policy import scrub_child_env

    raw = {
        "PATH": r"C:\Windows\System32",
        "SystemRoot": r"C:\Windows",
        "DEEPSEEK_API_KEY": "sk-secret",
        "OPENAI_API_KEY": "sk-other",
        "GITHUB_TOKEN": "ghp_123456",
        "AWS_SECRET_ACCESS_KEY": "secret",
        "DB_PASSWORD": "pw",
        "AUTH_COOKIE": "session=1",
        "CHRYS_HOME": "/tmp/chrys",
        "ICODE_CUA_OP_TIMEOUT": "60",
    }
    helper_env = scrub_child_env(raw, keep_cua=True)
    assert helper_env["PATH"] == r"C:\Windows\System32"
    assert helper_env["SystemRoot"] == r"C:\Windows"
    assert helper_env["ICODE_CUA_OP_TIMEOUT"] == "60"
    for secret_key in (
        "DEEPSEEK_API_KEY",
        "OPENAI_API_KEY",
        "GITHUB_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "DB_PASSWORD",
        "AUTH_COOKIE",
        "CHRYS_HOME",
    ):
        assert secret_key not in helper_env

    app_env = scrub_child_env(raw, keep_cua=False)
    assert "ICODE_CUA_OP_TIMEOUT" not in app_env


def test_tool_specs_cover_exact_seven_tools() -> None:
    assert set(TOOL_SPECS) == {
        "computer_list_apps",
        "computer_observe",
        "computer_act",
        "computer_app",
        "computer_clipboard",
        "computer_wait",
        "computer_close",
    }
    assert TOOL_SPECS["computer_list_apps"].requires_approval is False
    assert TOOL_SPECS["computer_observe"].requires_approval is False
    assert TOOL_SPECS["computer_wait"].requires_approval is False
    assert TOOL_SPECS["computer_close"].requires_approval is False
    assert TOOL_SPECS["computer_act"].requires_approval is True
    assert TOOL_SPECS["computer_app"].requires_approval is True
    assert TOOL_SPECS["computer_clipboard"].requires_approval is True


def test_allowed_apps_shadowed_by_prefix_block_keeps_safety_block_and_warns(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level("WARNING", logger="icode_computer_use.policy"):
        cfg = ComputerConfig.from_env({"ICODE_CUA_ALLOWED_APPS": "hyper-editor, notepad"})
    assert "hyper-editor" in cfg.allowed_apps
    assert "hyper" in cfg.blocked_apps
    assert "hyper-editor" in caplog.text and "prefix rules" in caplog.text
    check_app_allowed("notepad.exe", cfg)
    with pytest.raises(ComputerError) as exc:
        check_app_allowed("hyper-editor.exe", cfg)
    assert exc.value.code == "blocked"
