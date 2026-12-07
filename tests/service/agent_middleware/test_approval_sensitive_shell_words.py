# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Sensitive Shell words never take the read-only auto-approval, in every shell.

The sensitive-data check and the read-only analyzer read Shell words the way
the executing shell does, so a PowerShell ``id''_rsa``, an ``i${EMPTY}d_rsa``
or a ``find`` action assembled from an expansion still asks for approval,
while ordinary commands that merely use a variable keep the carve-out."""

from __future__ import annotations

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.judge import JudgeVerdict
from chrys.service.approval.policy import ApprovalMode
from tests.service.agent_middleware.test_approval import (
    _ctx,
    _FakeJudge,
    _Harness,
    _judge_reviews,
    _require_all_policy,
)


@pytest.mark.parametrize(
    ("tool_name", "command"),
    [
        # PowerShell: doubled quotes and backtick escapes splice a sensitive name.
        ("pwsh", "Get-Content $HOME/.ssh/id''_rsa"),
        ("pwsh", "Get-Content $HOME/.ssh/id`_rsa"),
        ("powershell", "Get-Content $HOME/.ssh/id''_rsa"),
        # An expansion can stand where a sensitive name or a find action appears.
        ("pwsh", "cat ~/i${EMPTY}d_rsa"),
        ("pwsh", "cat ~/.e${EMPTY}nv"),
        ("pwsh", "cat ~/.ssh/$env:FILE"),
        ("bash", "cat ~/.ssh/i${EMPTY}d_rsa"),
        ("bash", "cat ~/.ssh/$FILE"),
        ("bash", "find . -ex${EMPTY}ec sh -c 'id' ';'"),
        ("bash", "find . -exec${IFS}rm {} ';'"),
        ("cmd", "type C:\\Users\\x\\.aws\\credentials"),
        ("cmd", "type %USERPROFILE%\\.aws\\credentials"),
    ],
)
async def test_spliced_or_expanded_sensitive_shell_words_go_to_the_judge(
    tool_name: str, command: str, tmp_path
) -> None:
    """Neither quote splicing nor a shell expansion keeps the read-only carve-out."""
    await _judge_reviews(
        tool_name,
        "shell",
        {"command": command},
        policy=_require_all_policy("shell", tool_names=(tool_name,)),
        tmp_path=tmp_path,
    )


@pytest.mark.parametrize(
    ("tool_name", "command"),
    [("pwsh", "Get-Content README.md"), ("pwsh", "Get-ChildItem"), ("bash", 'find "$d" -name "*.py"')],
)
async def test_plain_shell_commands_keep_the_readonly_auto_approval(tmp_path, tool_name: str, command: str) -> None:
    """Checking every shell must not make an ordinary command ask."""
    bus = EventBus()
    judge = _FakeJudge(verdict=JudgeVerdict(approved=True, reason="reviewed"))
    mw = ApprovalMiddleware(
        approval_policy=_require_all_policy("shell", tool_names=(tool_name,)),
        event_bus=bus,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=judge,
        approval_log_dir=tmp_path,
    )
    h = await _Harness.attach(bus)

    await h.run(mw, _ctx(tool_name, "shell", {"command": command}))

    assert h.called
    assert h.requests == []
    assert judge.called_with is None
    assert mw.drain_decisions()[0]["status"] == "auto_approved"
