# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for approval safety classification helpers."""

from __future__ import annotations

import pytest

from chrys.service.approval.safety_classifier import (
    path_arg_may_access_sensitive_data,
    shell_arg_may_access_sensitive_data,
    shell_command_may_access_sensitive_data,
    target_may_access_sensitive_data,
)


def test_shell_sensitive_analysis_caps_pathological_unclosed_substitutions() -> None:
    """Large malformed substitution input is conservatively judged instead of rescanned quadratically."""
    command = "$(" * 5000
    assert shell_command_may_access_sensitive_data(command, shell_name="zsh") is True


@pytest.mark.parametrize(
    "path",
    [
        "~/.git-credentials",
        "~/Library/Keychains/login.keychain-db",
        "~/.kube/config",
        "~/.config/gh/hosts.yml",
        "~/.azure/accessTokens.json",
        "~/.azure/msal_token_cache.json",
        "~/.azure/msal_token_cache.bin",
    ],
)
def test_path_arg_flags_common_credential_stores(path: str) -> None:
    assert path_arg_may_access_sensitive_data({"path": path}) is True


@pytest.mark.parametrize(
    "raw_args",
    [
        {"arguments": ["~/.git-credentials"]},
        {"args": {"input": "~/.ssh/id_rsa"}},
    ],
)
def test_opaque_skill_script_arguments_are_not_reinterpreted_as_path_fields(raw_args: dict[str, object]) -> None:
    """Script tokens stay opaque; mandatory script approval is their security boundary."""
    assert path_arg_may_access_sensitive_data(raw_args) is False


@pytest.mark.parametrize(
    "path",
    [
        ".git/config",
        ".git/config.worktree",
        ".git/hooks/pre-commit",
        "/workspace/repo/.git/hooks/post-checkout",
    ],
)
def test_target_flags_git_execution_surfaces(path: str) -> None:
    assert target_may_access_sensitive_data(path) is True


@pytest.mark.parametrize("command", ["echo $PATH", "echo %PATH%", "echo hi"])
def test_shell_classification_does_not_escalate_non_sensitive_commands(command: str) -> None:
    assert shell_command_may_access_sensitive_data(command) is False


@pytest.mark.parametrize("path", [".env.example", ".env.sample", ".env.template"])
def test_env_template_exclusions_are_not_sensitive_but_env_is(path: str) -> None:
    assert target_may_access_sensitive_data(path) is False
    assert target_may_access_sensitive_data(".env") is True


def test_shell_args_json_payload_classifies_and_malformed_json_fails_open() -> None:
    assert shell_arg_may_access_sensitive_data('{"command": "echo $API_KEY"}') is True
    assert shell_arg_may_access_sensitive_data('{"command":') is False


@pytest.mark.parametrize(
    "command",
    [
        "cat ~/.ssh/i''d_rsa",
        'cat ~/.ssh/i""d_rsa',
        "cat .e''nv",
        "cat $'~/.ssh/id_rsa'",
        'cat $"~/.ssh/id_rsa"',
        "cat ~/.ssh/i\\d_rsa",
        "cat ~/.ssh/$'id_rsa'",
        "cat ~/.ssh/$'id_'$'rsa'",
    ],
)
def test_shell_sensitive_targets_use_decoded_posix_words(command: str) -> None:
    """Quote removal cannot make the read-only and sensitive checks disagree."""
    assert shell_command_may_access_sensitive_data(command, shell_name="bash") is True


def test_shell_sensitive_tokens_do_not_split_at_quoted_spaces() -> None:
    assert shell_command_may_access_sensitive_data("echo 'id_rsa harmless'", shell_name="bash") is True
    assert shell_command_may_access_sensitive_data("echo 'not_a_secret'", shell_name="bash") is False


def test_unsupported_or_malformed_posix_quoting_fails_closed() -> None:
    assert shell_command_may_access_sensitive_data("cat $'~/.ssh/i\\x64_rsa'", shell_name="bash") is True
    assert shell_command_may_access_sensitive_data("cat 'unterminated", shell_name="bash") is True


@pytest.mark.parametrize(
    ("shell_name", "command"),
    [
        # PowerShell has no POSIX escape character: doubled quotes and backticks splice a name.
        ("pwsh", "Get-Content $HOME/.ssh/id''_rsa"),
        ("pwsh", "Get-Content $HOME/.ssh/id`_rsa"),
        ("powershell", "Get-Content $HOME/.ssh/id''_rsa"),
        # An expansion's value is unknown; the static text around it still names a target.
        ("pwsh", "cat ~/i${EMPTY}d_rsa"),
        ("pwsh", "cat ~/.e${EMPTY}nv"),
        ("pwsh", "cat ~/.ss${EMPTY}h/id_rsa"),
        ("pwsh", "cat ~/.ssh/$env:FILE"),
        ("pwsh", "cat ~/.ssh/$FILE"),
        ("bash", "cat ~/i${EMPTY}d_rsa"),
        ("bash", "cat ~/.ssh/$FILE"),
        ("bash", "cat ~/.ssh/$(echo id_rsa)"),
        ("bash", "cat ~/.ssh/`echo id_rsa`"),
        ("cmd", "type C:\\Users\\x\\.aws\\credentials"),
        ("cmd", "type %USERPROFILE%\\.aws\\credentials"),
    ],
)
def test_shell_sensitive_targets_in_every_shell_and_around_expansions(shell_name: str, command: str) -> None:
    """Decoded words are checked in every shell; no expansion can hide a sensitive target."""
    assert shell_command_may_access_sensitive_data(command, shell_name=shell_name) is True


@pytest.mark.parametrize(
    ("shell_name", "command"),
    [
        ("pwsh", "Get-Content README.md"),
        ("pwsh", "Get-ChildItem"),
        ("pwsh", "Compare-Object $a $b"),
        ("pwsh", "Write-Output $HOME"),
        ("pwsh", "Get-Content $HOME/README.md"),
        ("bash", "cat $HOME"),
        ("bash", 'cat "$d/README.md"'),
        ("cmd", "type README.md"),
    ],
)
def test_shell_expansions_without_sensitive_text_are_not_flagged(shell_name: str, command: str) -> None:
    assert shell_command_may_access_sensitive_data(command, shell_name=shell_name) is False
