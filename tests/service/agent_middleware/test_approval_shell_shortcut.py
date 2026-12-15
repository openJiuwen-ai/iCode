# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shell approval shortcuts must respect sensitive executable positions."""

from __future__ import annotations

import asyncio
from itertools import product

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalResponse
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.judge import JudgeVerdict
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.profiles.agents.schema import ApprovalConfig
from tests.service.agent_middleware.test_approval import _ctx, _FakeJudge, _Harness, _mock_tool
from tests.support.waiting import wait_until


def _policy(require: bool) -> ApprovalPolicy:
    config = ApprovalConfig(default="auto", overrides={"shell": "require"} if require else {})
    return ApprovalPolicy(config, tools=[_mock_tool("bash", "shell")])


@pytest.mark.parametrize(
    ("command", "needs_review"),
    [
        ("xargs --help", False),
        ("xargs --version", False),
        ("cat <<'END-OF-FILE'\nhello (world)\nEND-OF-FILE", False),
        ("cat <<'END-OF-FILE' | grep hello\nhello (world)\nEND-OF-FILE", False),
        ("cat <<'END.OF.FILE'\nENDXOFXFILE\nhello (world)\nEND.OF.FILE", False),
        ("cat <<'EOF' | grep '<<'\nstd::cout << f(x);\nEOF", False),
        ("cat <<'EOF' <<< foo\nhello (world)\nEOF", False),
        ("cat <<'EOF' # see << docs\nhello (world)\nEOF", False),
        ("cat <<\\EOF\nhello (world)\nEOF", False),
        ("if env FOO=1 true; then echo ok; fi", False),
        ("if sudo -n true; then echo ok; fi", False),
        ("diff <(ls a) <(ls b)", False),
        ("tee >(cat) </dev/null", False),
        ("xargs --help printenv", True),
        ("xargs -0 --help", True),
        ("cat <<'END-OF-FILE'\nhello (world)\nEND-OF-FILE\nprintenv", True),
        ("cat <<'END.OF.FILE'\nENDXOFXFILE\nhello (world)", True),
        ("for i in 1 2; do xargs -n 1 printenv; done", True),
        ("for i in 1 2; do printenv; done", True),
        ("diff <(ls a) <(printenv)", True),
        ("tee >(printenv) </dev/null", True),
        ("cat <<'EOF' | cat <<'EOF2'\nhello\nEOF\n(printenv)\nEOF2", True),
    ],
)
async def test_explicit_shell_auto_override(command, needs_review):
    config = ApprovalConfig(default="require", overrides={"shell": "auto"})
    policy = ApprovalPolicy(config, tools=[_mock_tool("bash", "shell")])
    bus = EventBus()
    mw = ApprovalMiddleware(policy, bus, approval_mode=ApprovalMode.MANUAL)
    h = await _Harness.attach(bus)
    task = h.start(mw, _ctx("bash", "shell", {"command": command}))
    try:
        assert await wait_until(lambda: task.done() or bool(h.requests))
        if needs_review:
            (request,) = h.requests
            assert not h.called
            await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))
            await task
            assert not h.called
        else:
            assert not h.requests
            await task
            assert h.called
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await mw.close()


@pytest.mark.parametrize("mode", [ApprovalMode.MANUAL, ApprovalMode.AUTO])
@pytest.mark.parametrize(
    ("command", "require"),
    [
        *product(("'printenv'", "LANG=C env", "sudo -nuroot printenv", "(printenv)"), (True, False)),
        ("cat <<'EOF' | printenv\nhello\nEOF", False),
        ("cd dir && cat <<'EOF' | 'printenv'\nhello\nEOF", False),
        ("cat <<'EOF' > .env\nhello\nEOF", False),
        ("cat <<'EOF' | xargs --eof sh\nhello\nEOF", False),
        ("cat <<'EOF' | grep hello\nhello (world)\nEOF\n(printenv)", False),
        ("cd dir && cat <<'EOF'\nhello (world)\nEOF\nprintenv", False),
        ("if command printenv; then echo ok; fi", False),
        ("if command -p env; then echo ok; fi", False),
        ("if env; then echo ok; fi", False),
        ("if command -Z git; then echo ok; fi", False),
        ("ls >| /dev/null | printenv", False),
        ("xargs -E '' printenv", False),
        ("xargs -E", False),
        ("xargs -E", True),
        ("xargs -n1 printenv", False),
        ("xargs -I{} env", False),
        ("xargs -n1 wc -l", True),
    ],
)
async def test_shell_command_enters_approval(tmp_path, command, require, mode):
    bus = EventBus()
    judge = _FakeJudge(JudgeVerdict(approved=True, reason="reviewed")) if mode is ApprovalMode.AUTO else None
    mw = ApprovalMiddleware(_policy(require), bus, approval_mode=mode, approval_judge=judge, approval_log_dir=tmp_path)
    h = await _Harness.attach(bus)
    task = h.start(mw, _ctx("bash", "shell", {"command": command}))
    try:
        assert await wait_until(lambda: task.done() or bool(h.requests))
        (request,) = h.requests
        assert request.judging is (judge is not None)
        if judge is not None:
            assert await wait_until(lambda: judge.called_with is not None)
            assert judge.called_with["args"] == {"command": command}
        else:
            assert not h.called
            await bus.publish(ApprovalResponse(request_id=request.request_id, approved=False))
        assert await wait_until(task.done)
        await task
        assert h.called is (judge is not None)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await mw.close()


@pytest.mark.parametrize(
    ("command", "require"),
    [
        ("ls >/dev/null", True),
        ("ls >| /dev/null", True),
        ("ls | wc -l", True),
        ("find . -name '*.py' | xargs -I {} wc -l {}", True),
        ("xargs -L 1 wc -l", True),
        ("xargs -E EOF wc -l", True),
        ("xargs -E '' wc -l", True),
        ("xargs --replace={} wc -l {}", True),
        ("xargs --max-lines=1 wc -l", True),
        ("xargs --eof=EOF wc -l", True),
        ("xargs --eof= wc -l", True),
        ("for i in 1 2; do xargs -n 1 wc -l; done", True),
        ("for i in 1 2; do LANG=C xargs -n 1 wc -l; done", True),
        ("cat <<'EOF'\nhello (world)\nEOF", False),
        ("cat <<'EOF' | grep hello\nhello (world)\nEOF", False),
        ("cat <<'EOF' > notes.txt\nhello (world)\nEOF", False),
        ("cd dir && cat <<'EOF'\nhello (world)\nEOF", False),
        ("if command -v git >/dev/null; then echo ok; fi", False),
        ("if ! command -v git >/dev/null; then echo missing; fi", False),
        ("while command -V git >/dev/null; do echo ok; done", False),
        ("if command -pv git; then echo ok; fi", False),
        ("find . -name '*.py' | xargs -n1 wc -l", False),
        ("find . -name '*.py' | xargs -P4 wc -l", False),
        ("find . -name '*.py' | xargs -I{} wc -l {}", False),
        ("xargs -L1 wc -l", False),
        ("xargs -EEOF wc -l", False),
        ("env -u BAR ls", False),
    ],
)
async def test_benign_shell_shortcut_skips_prompt(command, require):
    bus = EventBus()
    mw = ApprovalMiddleware(_policy(require), bus, approval_mode=ApprovalMode.MANUAL)
    h = await _Harness.attach(bus)
    task = h.start(mw, _ctx("bash", "shell", {"command": command}))
    try:
        assert await wait_until(lambda: task.done() or bool(h.requests))
        assert not h.requests
        await task
        assert h.called
        if require:
            assert mw.drain_decisions()[0]["status"] == "auto_approved"
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await mw.close()
