# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""CLI output consumes only the owning turn's terminal text."""

from __future__ import annotations

import json

import pytest

from chrys.app.cli.run import _write_result
from chrys.foundation.events.types import InvocationMessage, UserMessage
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.sdk import InputReceipt
from tests.support.invocation_events import ORIGINS, PHASES, projection_event


@pytest.mark.parametrize("as_json", (False, True))
async def test_cli_child_final_never_replaces_main_result(
    as_json: bool, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    class ProjectedHost(ChrysSessionHost):
        @property
        def session_id(self):
            return "s1"

    host = ProjectedHost(session_id="s1")
    host._started = True

    async def emit_turn(message: UserMessage) -> InputReceipt:
        await host.event_bus.publish(
            InvocationMessage(session_id="s1", origin=ORIGINS[0], text="owned final", is_final=True)
        )
        for origin in ORIGINS[1:]:
            for phase in PHASES:
                await host.event_bus.publish(projection_event(origin, phase))
        return InputReceipt("started", message.event_id, message.timestamp, text=message.text)

    monkeypatch.setattr(host._inputs, "submit", emit_turn)
    try:
        result = await host.run_until_final("prompt")
    finally:
        await host.shutdown()
    assert result.text == "owned final"
    _write_result(result, as_json=as_json, duration=1)
    captured = capsys.readouterr()
    assert captured.err == ""
    if as_json:
        assert json.loads(captured.out) == {"session_id": "s1", "result": "owned final", "duration": 1}
    else:
        assert captured.out == "owned final\n"
