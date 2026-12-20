# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Model admission, callback ownership, cancellation and rejected spend."""

from __future__ import annotations

import asyncio

import pytest

from chrys.extensions import ModelError, ModelMessage
from chrys.foundation.errors import ProviderResponseError
from chrys.kernel import ChatResponse, Message
from chrys.service.extension_model import ExtensionModels
from chrys.service.profiles.models.schema import ModelProfile

_INPUT = [ModelMessage("user", "test")]


class Transport:
    STORES_BY_DEFAULT = True

    def __init__(self):
        self.gate = asyncio.Event()
        self.two = asyncio.Event()
        self.active = 0
        self.peak = 0

    async def auxiliary_response(self, messages, *, options, stream, usage):
        assert options["store"] is False
        assert options["max_tokens"] <= 4096
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            if self.active == 2:
                self.two.set()
            await self.gate.wait()
            return ChatResponse(messages=[Message("assistant", ["ok"])])
        finally:
            self.active -= 1


def _host(client, report=None):
    return ExtensionModels(client, ModelProfile(id="local", name="local", model_id="code"), None, report)


@pytest.mark.parametrize(
    ("provider", "api_style", "expected"),
    [
        ("openai", "chat_completions", {"stream_requires_finish_reason": True}),
        ("anthropic", "chat_completions", {"thinking_block_binding": "off", "auto_interleaved_thinking": False}),
        ("openai", "responses", {"include": []}),
        ("deepseek-openai", "responses", {"include": []}),
    ],
)
def test_compatibility_options_stay_with_their_dialect(provider, api_style, expected):
    profile = ModelProfile(id="local", name="local", provider=provider, api_style=api_style)
    headers = {"X-Route": "local"}
    options = {
        "extra_headers": headers,
        "include": [],
        "stream_requires_finish_reason": True,
        "thinking_block_binding": "off",
        "auto_interleaved_thinking": False,
        "extra_body": {"tools": [], "instructions": "main only"},
    }
    host = ExtensionModels(Transport(), profile, options, None)
    assert host.request_options(100) == {**expected, "extra_headers": headers, "store": False, "max_tokens": 100}


async def test_parallel_tools_share_limits_and_cancel_cleanly():
    transport = Transport()
    host = _host(transport)

    async def call():
        return await host.bind("one", "demo", "tool").complete(_INPUT)

    tasks = [asyncio.create_task(call()) for _ in range(4)]
    try:
        await asyncio.wait_for(transport.two.wait(), 2)
        tasks[0].cancel()
        transport.gate.set()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        assert isinstance(results[0], asyncio.CancelledError)
        assert [r.text for r in results[1:]] == ["ok"] * 3
        assert transport.peak == 2 and transport.active == 0
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def test_quota_timeout_and_expired_lease():
    transport = Transport()
    host = _host(transport)
    model = host.bind("one", "demo", "tool")
    with pytest.raises(ModelError, match="owning"):
        await asyncio.create_task(model.complete(_INPUT))
    with pytest.raises(ModelError, match="timed out"):
        await model.complete(_INPUT, timeout=0.01)
    assert transport.active == 0
    with pytest.raises(ModelError, match="token limit"):
        await model.complete([ModelMessage("user", "a" * 270000)])
    transport.gate.set()
    for _ in range(7):
        await model.complete(_INPUT)
    with pytest.raises(ModelError, match="budget"):
        await host.bind("one", "other", "tool").complete(_INPUT)
    model.release()
    with pytest.raises(ModelError, match="owning"):
        await model.complete(_INPUT)
    assert (await host.bind("two", "demo", "tool").complete(_INPUT)).text == "ok"


async def test_rejected_response_is_accounted_before_error():
    class Reject(Transport):
        async def auxiliary_response(self, *args, **kwargs):
            raise ProviderResponseError(
                "invalid",
                "private provider detail",
                retryable=False,
                usage_details={"input_token_count": 4, "output_token_count": 8},
            )

    reported = []
    host = _host(Reject(), reported.append)
    with pytest.raises(ModelError, match="Invalid auxiliary"):
        await host.bind("one", "demo", "tool").complete(_INPUT)
    assert len(reported) == 1 and reported[0]["total_token_count"] == 12


@pytest.mark.parametrize("interrupted", [False, True])
async def test_streamed_spend_is_recorded_once_even_if_transport_breaks(interrupted):
    from dataclasses import replace

    import httpx
    from anthropic import AsyncAnthropic

    from chrys.foundation.trajectory.context import trajectory_scope
    from chrys.foundation.trajectory.envelope import ActorRole
    from chrys.foundation.trajectory.event_types import EventType
    from chrys.service.llm.anthropic_messages.client import AnthropicMessagesClient
    from chrys.service.llm.observer import WireCallObserver
    from tests.service.trajectory._fakes import FakeSink, make_context
    from tests.support.scripted_wire import ScriptedWire
    from tests.support.wire_cases._kit import anth_events, anth_text, sse_reply

    events = anth_events(anth_text("ok", message_id="msg_1"))
    reply = replace(sse_reply(events[:-1]), breaks_off=True) if interrupted else sse_reply(events)
    wire = ScriptedWire([reply])
    reports = []
    sink = FakeSink()
    async with httpx.AsyncClient(transport=wire.transport, trust_env=False) as http:
        client = AnthropicMessagesClient(
            model="test",
            observer=WireCallObserver(),
            sdk_client=AsyncAnthropic(
                api_key="sk-test", base_url="https://test.invalid/v1", http_client=http, max_retries=0
            ),
        )
        call = _host(client, reports.append).bind("turn", "digest", "tool")
        with trajectory_scope(make_context(sink)):
            if interrupted:
                with pytest.raises(ModelError):
                    await call.complete(_INPUT)
            else:
                assert (await call.complete(_INPUT)).text == "ok"
    exchange = sink.only(EventType.MODEL_EXCHANGE_FINISHED)
    assert exchange.actor.role == ActorRole.EXTENSION
    usage = exchange.payload["usage"]["normalized"]
    assert (usage["input_total"], usage["output_total"]) == (70, 9)
    (report,) = reports
    assert report["total_token_count"] == 79
