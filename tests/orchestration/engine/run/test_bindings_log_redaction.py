# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for turn-failure log and traceback redaction in TurnBindings."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

import pytest

from chrys.foundation.errors import REDACTED
from chrys.foundation.events.types import Error, UserMessage
from chrys.service.llm.mock import MockChatClient
from tests.orchestration.engine.run.test_retry_integration import started_retry_engine
from tests.support.waiting import ENGINE_TURN_TIMEOUT, await_run_task_chain, wait_for

if TYPE_CHECKING:
    from pathlib import Path


@pytest.mark.asyncio
async def test_turn_failure_redacts_error_and_debug_traceback(
    agent_engine,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FailingClient(MockChatClient):
        async def _inner_get_response(self, *args, **kwargs):
            raise RuntimeError(
                "Upstream failed at https://api.example.test/v1/chat?api_key=turn-query-secret\r\n"
                "\x1b[31mAuthorization: Bearer turn-bearer-secret\x1b[0m"
            )

    started = await started_retry_engine(
        agent_engine,
        tmp_path,
        monkeypatch,
        client_factory=_FailingClient,
    )
    engine = started.engine
    with caplog.at_level(logging.DEBUG, logger="chrys.orchestration.engine.run.bindings"):
        await started.bus.publish(UserMessage(text="hello", session_id=engine.session_id))
        await wait_for(
            lambda: any(isinstance(event, Error) for event in started.events),
            timeout=ENGINE_TURN_TIMEOUT,
            description="turn Error event",
        )
        await await_run_task_chain(engine, turn_state=engine.turns.turn_state)

    records = [record for record in caplog.records if record.name == "chrys.orchestration.engine.run.bindings"]
    error_records = [record for record in records if record.levelno == logging.ERROR]
    tb_records = [
        record for record in records if record.levelno == logging.DEBUG and "Turn traceback:" in record.getMessage()
    ]

    assert len(error_records) == 1
    assert len(tb_records) == 1

    error_msg = error_records[0].getMessage()
    tb_msg = tb_records[0].getMessage()

    assert "Turn error:" in error_msg
    assert "\n" not in error_msg
    assert "\r" not in error_msg
    assert "\x1b" not in error_msg
    assert "Turn traceback:\nTraceback" in tb_msg
    assert error_msg == "Turn error: RuntimeError"
    assert tb_msg.endswith("RuntimeError")
    assert "api.example.test" not in tb_msg
    for secret in ("turn-query-secret", "turn-bearer-secret"):
        assert secret not in error_msg
        assert secret not in tb_msg


def test_workflow_runner_log_exception_redacts_summary_and_debug_traceback(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from chrys.orchestration.workflows.runner import WorkflowRunner

    runner = object.__new__(WorkflowRunner)
    exc = RuntimeError(
        "agent open failed https://gw.example.test/v1?gatewayToken=wf-query-secret Authorization: Bearer wf-bearer"
    )
    with caplog.at_level(logging.DEBUG, logger="chrys.orchestration.workflows.runner"):
        diagnostic = runner._log_exception(
            logging.WARNING, "workflow run %s: agent node %s could not open", "run-1", "n1", exc=exc
        )

    warn_records = [
        r for r in caplog.records if r.name == "chrys.orchestration.workflows.runner" and r.levelno == logging.WARNING
    ]
    tb_records = [
        r for r in caplog.records if r.name == "chrys.orchestration.workflows.runner" and r.levelno == logging.DEBUG
    ]
    assert len(warn_records) == 1
    assert len(tb_records) == 1
    warn_msg = warn_records[0].getMessage()
    tb_msg = tb_records[0].getMessage()
    assert warn_records[0].exc_info is None
    assert warn_msg.endswith(": RuntimeError")
    assert "gw.example.test" not in tb_msg
    assert f"https://gw.example.test/v1?{REDACTED}" in diagnostic
    for secret in ("wf-query-secret", "wf-bearer"):
        assert secret not in warn_msg
        assert secret not in tb_msg
