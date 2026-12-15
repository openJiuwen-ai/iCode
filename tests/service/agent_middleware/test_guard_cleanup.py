# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Runtime boundary regressions from the sandbox review."""

from __future__ import annotations

import asyncio
from unittest.mock import create_autospec

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.models.execution_validity import CommitTaskGroup, ExecutionValidityLatch, PassExecutionBinding
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.approval.policy import ApprovalPolicy
from chrys.service.profiles.agents.schema import ApprovalConfig
from chrys.service.sandbox.tool_calls import ToolCalls
from tests.support.waiting import wait_for


@pytest.mark.parametrize("owner", ["pass", "fallback", "both"])
@pytest.mark.parametrize("failure", ["none", "oserror", "cancel"], ids=["normal", "adapter-error", "caller-cancel"])
async def test_close_waits_for_accepted_commits(monkeypatch, owner, failure):
    calls = create_autospec(ToolCalls, instance=True, spec_set=True)
    entered_close = asyncio.Event()

    def adapter_close():
        entered_close.set()
        if failure == "oserror":
            raise OSError("injected adapter cleanup failure")

    calls.close.side_effect = adapter_close
    mw = ApprovalMiddleware(ApprovalPolicy(ApprovalConfig(default="skip")), EventBus())
    monkeypatch.setattr(mw, "_guard_calls", calls)
    group = CommitTaskGroup()
    latch = ExecutionValidityLatch()
    mw.bind_pass(PassExecutionBinding(validity=latch.validity, commit_tasks=group))
    release = asyncio.Event()
    entered = []
    tasks = []

    async def commit(ready):
        ready.set()
        await release.wait()

    groups = {"pass": [group], "fallback": [mw._fallback_commit_tasks], "both": [group, mw._fallback_commit_tasks]}[
        owner
    ]
    for target in groups:
        ready = asyncio.Event()
        entered.append(ready)
        tasks.append(target.track(asyncio.create_task(commit(ready))))
    closing = None
    try:
        await wait_for(lambda: all(event.is_set() for event in entered))
        closing = asyncio.create_task(mw.close())
        await wait_for(lambda: entered_close.is_set() or closing.done())
        assert entered_close.is_set()
        if failure == "cancel":
            closing.cancel()
            # Let cancellation reach drain while accepted commits stay blocked.
            # A scheduler barrier, not a timed sleep, detects premature return.
            cancellation_delivered = asyncio.Event()
            asyncio.get_running_loop().call_soon(cancellation_delivered.set)
            await cancellation_delivered.wait()
        assert not closing.done(), "cleanup returned before accepted commit tasks completed"
        release.set()
        result = (await asyncio.gather(closing, return_exceptions=True))[0]
        assert all(task.done() and not task.cancelled() for task in tasks)
        expected_error = {"none": type(None), "oserror": OSError, "cancel": asyncio.CancelledError}[failure]
        assert isinstance(result, expected_error), "drain must preserve the original cleanup error/cancellation"
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        if closing is not None:
            await asyncio.gather(closing, return_exceptions=True)
