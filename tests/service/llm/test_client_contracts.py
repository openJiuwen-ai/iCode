# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Client contracts over the real ``create_client`` stack and provider SDKs, behind a scripted transport.

How the clients behave toward the layers around them: the traits the kernel
reads off the class and through the stack, that a stream sends nothing until
it is consumed and releases its connection when cancelled or closed early,
that request observers see the exact views sent, that a tool batch is
published before its tools run, that internal side calls are neither timed
nor published (nor reported to a forwarded exchange trace) while the
LAST_WORDS side call reports an exchange of its own, that concurrent
requests on one client keep their own exchange traces, the exact chat and
tool span attributes, the exact User-Agent, that a profile header spelled in
another case goes out once, the text a failed request is wrapped in, the SDK
retry hook Chrys overrides, that importing the package loads no provider
SDK, and that building an Anthropic client loads no OpenAI SDK.
"""

from __future__ import annotations

import ast
import asyncio
import contextlib
import dataclasses
import importlib
import inspect
import json
import os
import platform
import subprocess
import sys
import textwrap
import threading
from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from importlib.abc import Loader
from importlib.machinery import ModuleSpec
from types import ModuleType
from typing import TYPE_CHECKING, Any
from unittest import mock

import httpx
import pytest
from opentelemetry.trace import SpanKind, StatusCode

from chrys import __version__
from chrys.foundation.errors import ProviderResponseError
from chrys.foundation.trajectory.context import TRAJECTORY_EXCHANGE_KWARG, ExchangeTrace, trajectory_scope
from chrys.foundation.trajectory.event_types import EventType, ExchangeOutcome
from chrys.foundation.trajectory.ids import new_analytics_id
from chrys.foundation.trajectory_timing import TRAJECTORY_TIMING_KEY
from chrys.foundation.util.chrys_headers import MODEL_ID_HEADER
from chrys.kernel import (
    TELEMETRY_GATE,
    Agent,
    ChatClientException,
    ChatResponseUpdate,
    LastWordsCompletion,
    Message,
    ResponseStream,
    instrumentation,
    internal_side_call_scope,
    tool,
)
from chrys.kernel.client import _ClientLastWordsCompleter
from chrys.kernel.exceptions import ChatClientInvalidRequestException
from chrys.service.llm.clients import create_client
from chrys.service.llm.one_shot import get_final_response
from chrys.service.llm.openai_exceptions import OpenAIContentFilterException
from chrys.service.profiles.models.options import effective_chat_options
from chrys.service.profiles.models.schema import API_STYLE_RESPONSES, ModelProfile
from chrys.service.session.message_metadata import MESSAGE_CREATED_AT_KEY
from tests.service.trajectory._fakes import FakeSink, make_context
from tests.support.scripted_wire import ScriptedWire, pin_wire_inputs, route_clients_to
from tests.support.waiting import ENGINE_TEST_WAIT_TIMEOUT, ENGINE_TURN_TIMEOUT, wait_for, wait_until
from tests.support.wire_cases import CASES, Case, Reply
from tests.support.wire_cases._kit import (
    ANTH_USAGE_1,
    CC_USAGE_1,
    RESP_USAGE_1,
    anth_message,
    anth_replies,
    anth_text,
    anth_weather_turns,
    cc_completion,
    cc_lookup_call,
    cc_replies,
    cc_text,
    cc_weather_turns,
    json_reply,
    resp_events,
    resp_function_call,
    resp_message,
    resp_replies,
    resp_response,
    resp_weather_turns,
    sse_reply,
)

if TYPE_CHECKING:
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

# Every (provider, api_style) pair, named by its grid case prefix.
COMBOS = ("openai_cc", "deepseek_cc", "glm_cc", "openai_responses", "deepseek_responses", "anthropic")
# The wire protocol each combo speaks.
PROTOCOLS = {
    "openai_cc": "cc",
    "deepseek_cc": "cc",
    "glm_cc": "cc",
    "openai_responses": "responses",
    "deepseek_responses": "responses",
    "anthropic": "anthropic",
}
MODES = pytest.mark.parametrize("stream", [False, True], ids=["send", "stream"])
# The first grid turn answers with this text beside its tool call.
FIRST_TURN_TEXT = "Let me check the weather."


def _case(combo: str, *, stream: bool) -> Case:
    return CASES[f"{combo}_{'stream' if stream else 'send'}"]


def _options(case: Case) -> dict[str, Any]:
    return {**(effective_chat_options(case.profile()) or {}), **case.options()}


@contextlib.asynccontextmanager
async def _stack(
    case: Case, transport: httpx.AsyncBaseTransport, monkeypatch: pytest.MonkeyPatch, **kwargs: Any
) -> AsyncIterator[Any]:
    route_clients_to(transport, monkeypatch)
    stack = await create_client(case.profile(), session_id="contracts", **kwargs)
    try:
        yield stack
    finally:
        await stack.aclose()


async def _land(result: Any, *, stream: bool) -> Any:
    return await (result.get_final_response() if stream else result)


# ---------------------------------------------------------------------------
# Traits
# ---------------------------------------------------------------------------

# OTEL provider name, stores by default, forces stateless, minimum output cap, service URL.
TRAITS: dict[str, tuple[str, bool, bool, int, str]] = {
    "openai_cc": ("openai", False, True, 1, "https://api.openai.com/v1/"),
    "deepseek_cc": ("openai", False, True, 1, "https://api.deepseek.com"),
    "glm_cc": ("openai", False, True, 1, "https://open.bigmodel.cn/api/paas/v4/"),
    "openai_responses": ("openai", True, False, 16, "https://api.openai.com/v1/"),
    "deepseek_responses": ("openai", False, True, 16, "https://api.deepseek.com"),
    "anthropic": ("anthropic", False, True, 1, "https://api.anthropic.com"),
}


def _traits(holder: Any, client: Any) -> tuple[str, bool, bool, int, str]:
    return (
        holder.OTEL_PROVIDER_NAME,
        holder.STORES_BY_DEFAULT,
        holder.FORCES_STATELESS,
        holder.MIN_OUTPUT_CAP_TOKENS,
        client.service_url(),
    )


@pytest.mark.parametrize("combo", COMBOS)
async def test_wire_client_traits(combo: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """Callers read the traits off the wire class and through the stack, which forwards them."""
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=False)
    async with _stack(case, ScriptedWire(()).transport, monkeypatch) as stack:
        wire = stack.inner.inner
        assert _traits(type(wire), wire) == TRAITS[combo]
        assert _traits(stack, stack) == TRAITS[combo]


async def test_mock_client_traits() -> None:
    profile = ModelProfile(id="mock", name="mock", provider="mock", model_id="mock-model")
    client = await create_client(profile, session_id="contracts")
    try:
        assert _traits(client, client) == ("unknown", False, False, 1, "Unknown")
    finally:
        await client.aclose()


# ---------------------------------------------------------------------------
# Streams are lazy
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("combo", COMBOS)
@pytest.mark.parametrize("layer", ["inner", "wire", "stack"])
async def test_a_stream_sends_nothing_until_it_is_consumed(
    combo: str, layer: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every layer hands back the stream itself, synchronously, and the request leaves on consumption."""
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=True)
    wire = ScriptedWire(case.replies)
    async with _stack(case, wire.transport, monkeypatch) as stack:
        client = stack.inner.inner
        messages = case.messages()
        options = _options(case)
        if layer == "inner":
            stream = client._inner_get_response(messages=messages, stream=True, options=options)
        elif layer == "wire":
            stream = client.get_response(messages, stream=True, options=options)
        else:
            stream = stack.get_response(messages, stream=True, options=options)
        assert isinstance(stream, ResponseStream)
        assert not await wait_until(lambda: wire.requests, timeout=0.2)

        await stream.get_final_response()

    # The tool loop runs the tool and asks again; a single layer asks once.
    assert len(wire.requests) == (2 if layer == "stack" else 1)


class _StalledBody(httpx.AsyncByteStream):
    """Serve every SSE event but the last one that sends data, then stall until closed.

    A closing ``[DONE]`` sends none: a Chat Completions stream that sent its
    usage after its finish reason has ended, so its usage is held back instead.
    """

    def __init__(self, body: bytes) -> None:
        events = body.split(b"\n\n")[:-1]
        if events[-1] == b"data: [DONE]":
            events.pop()
        self._head = b"\n\n".join(events[:-1]) + b"\n\n"
        self._closing = asyncio.Event()
        self.served = asyncio.Event()
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self._head
        self.served.set()
        await self._closing.wait()

    async def aclose(self) -> None:
        self.closed = True
        self._closing.set()


# The grid streams, plus the two Responses paths that open their SDK stream differently:
# the structured-output helper and the background resume.
_STALLED_STREAMS = (
    *(f"{combo}_stream" for combo in COMBOS),
    "openai_responses_structured_stream",
    "openai_responses_resume_stream",
)


@pytest.mark.parametrize("name", _STALLED_STREAMS)
@pytest.mark.parametrize("ending", ["cancelled", "closed"])
async def test_a_stream_left_early_releases_its_connection(
    name: str, ending: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A consumer cancelled mid-stream, or closing the stream after its first update, closes the response body."""
    pin_wire_inputs(monkeypatch)
    case = CASES[name]
    reply = case.replies[0]
    body = _StalledBody(reply.body)

    def handle(request: httpx.Request) -> httpx.Response:
        return httpx.Response(reply.status, headers=list(reply.headers), stream=body, request=request)

    async with _stack(case, httpx.MockTransport(handle), monkeypatch) as stack:
        stream = stack.inner.inner.get_response(case.messages(), stream=True, options=_options(case))
        if ending == "closed":
            await anext(stream)
            assert not body.closed
            await stream.aclose()
        else:

            async def consume() -> None:
                async for _ in stream:
                    pass

            task = asyncio.create_task(consume())
            try:
                await wait_for(
                    lambda: body.served.is_set() or task.done(),
                    timeout=ENGINE_TEST_WAIT_TIMEOUT,
                    description="the stream stalls mid-body",
                )
                if task.done():
                    await task
                assert not body.closed
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        assert body.closed


# ---------------------------------------------------------------------------
# Request observation
# ---------------------------------------------------------------------------


def _parameters(function: Callable[..., Any]) -> list[tuple[str, Any, Any]]:
    return [
        (parameter.name, parameter.kind, parameter.default)
        for parameter in inspect.signature(function).parameters.values()
    ]


@pytest.mark.parametrize("combo", COMBOS)
@MODES
async def test_the_request_observer_sees_the_exact_views_sent(
    combo: str, stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The middleware layer observes the caller's messages, the client the fresh wire views it then sends.

    A view is a new wrapper with a new contents list over the caller's very
    Content objects and metadata dict: identity is how request contents are
    matched back to conversation state.
    """
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies[:1])
    observed: list[list[Message]] = []
    sent: list[list[Message]] = []
    async with _stack(case, wire.transport, monkeypatch) as stack:
        client = stack.inner.inner
        send = client._inner_get_response

        def spy(*, messages: Sequence[Message], stream: bool = False, options: Mapping[str, Any], **kwargs: Any) -> Any:
            sent.append(list(messages))
            return send(messages=messages, stream=stream, options=options, **kwargs)

        assert _parameters(spy) == _parameters(send)
        monkeypatch.setattr(client, "_inner_get_response", spy)
        messages = case.messages()
        await _land(
            stack.inner.get_response(
                messages,
                stream=stream,
                options=_options(case),
                request_message_observer=lambda views: observed.append(list(views)),
            ),
            stream=stream,
        )

    assert len(observed) == 2
    assert len(sent) == 1
    assert [view is message for view, message in zip(observed[0], messages, strict=True)] == [True] * len(messages)
    views = sent[0]
    assert [view is seen for view, seen in zip(views, observed[1], strict=True)] == [True] * len(views)
    for view, message in zip(views, messages, strict=True):
        assert view is not message
        assert view.contents is not message.contents
        assert [content is original for content, original in zip(view.contents, message.contents, strict=True)] == [
            True
        ] * len(message.contents)
        assert view.additional_properties is message.additional_properties


# ---------------------------------------------------------------------------
# A tool batch is published before its tools run
# ---------------------------------------------------------------------------


def _call_only_replies(combo: str, *, stream: bool) -> tuple[Reply, ...]:
    """The grid weather turns, with no text beside the first turn's tool call."""
    protocol = PROTOCOLS[combo]
    if protocol == "cc":
        call = {"role": "assistant", "content": None, "tool_calls": [cc_lookup_call()]}
        first = cc_completion(
            response_id="chatcmpl-golden-1", message=call, finish_reason="tool_calls", usage=CC_USAGE_1
        )
        return cc_replies((first, cc_weather_turns()[1]), stream=stream)
    if protocol == "responses":
        output = [resp_function_call("fc_golden_1", "call_lookup_1")]
        first = resp_response(response_id="resp_golden_1", output=output, usage=RESP_USAGE_1)
        return resp_replies((first, resp_weather_turns()[1]), stream=stream)
    call_block = {"type": "tool_use", "id": "toolu_golden_1", "name": "lookup", "input": {"city": "Paris"}}
    first = anth_message(message_id="msg_golden_1", content=[call_block], stop_reason="tool_use", usage=ANTH_USAGE_1)
    return anth_replies((first, anth_weather_turns()[1]), stream=stream)


@pytest.mark.parametrize("combo", COMBOS)
@MODES
@pytest.mark.parametrize("said", [FIRST_TURN_TEXT, ""], ids=["text", "call_only"])
async def test_a_tool_batch_is_published_before_its_tools_run(
    combo: str, stream: bool, said: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The publisher hears the text beside a batch's calls, or ``""`` as its boundary, before the tools run.

    Both paths call it once the response lands: the stream path as it
    finalizes, the send path as the response returns.
    """
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies if said else _call_only_replies(combo, stream=stream))
    published: list[str] = []
    heard_by_tool: list[list[str]] = []

    @tool(name="lookup", description="Look up the weather in a city.")
    def lookup(city: str) -> str:
        heard_by_tool.append(list(published))
        return f"Sunny in {city}."

    async with _stack(case, wire.transport, monkeypatch, on_intermediate_text=published.append) as stack:
        options = {**_options(case), "tools": [lookup]}
        await _land(stack.get_response(case.messages(), stream=stream, options=options), stream=stream)

    assert heard_by_tool == [[said]]
    assert published == [said]


# ---------------------------------------------------------------------------
# Internal side calls
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("combo", COMBOS)
@MODES
@pytest.mark.parametrize("side_call", [False, True], ids=["conversation", "side_call"])
async def test_internal_side_calls_are_neither_timed_nor_published(
    combo: str, stream: bool, side_call: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A conversation response is stamped, published and reported to its exchange; a side call's is not.

    Both run under a main-actor context with its exchange trace forwarded, as
    a side call inherits the conversation's client kwargs verbatim.
    """
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies[:1])
    sink = FakeSink()
    context = make_context(sink).with_cycle(new_analytics_id()).with_exchange(new_analytics_id())
    published: list[str] = []

    async with _stack(case, wire.transport, monkeypatch, on_intermediate_text=published.append) as stack:
        client = stack.inner.inner
        with trajectory_scope(context), internal_side_call_scope() if side_call else contextlib.nullcontext():
            result = client.get_response(
                case.messages(),
                stream=stream,
                options=_options(case),
                client_kwargs={TRAJECTORY_EXCHANGE_KWARG: ExchangeTrace(context)},
            )
            response = await _land(result, stream=stream)

    stamps = [
        [key for key in (MESSAGE_CREATED_AT_KEY, TRAJECTORY_TIMING_KEY) if key in message.additional_properties]
        for message in response.messages
    ]
    exchange_events = [
        len(sink.of_type(event_type))
        for event_type in (EventType.MODEL_EXCHANGE_STARTED, EventType.MODEL_EXCHANGE_FINISHED)
    ]
    assert response.messages
    if side_call:
        assert stamps == [[]] * len(response.messages)
        assert published == []
        assert sink.drafts == []
    else:
        assert stamps == [[MESSAGE_CREATED_AT_KEY, TRAJECTORY_TIMING_KEY]] * len(response.messages)
        assert published == [FIRST_TURN_TEXT]
        assert exchange_events == [1, 1]


@pytest.mark.parametrize("combo", COMBOS)
@MODES
async def test_the_last_words_side_call_reports_an_exchange_of_its_own(
    combo: str, stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Handed the live call's client kwargs, the completer reports its call as the completer side call.

    Its exchange hangs off the run, not off the conversation's exchange
    forwarded in those kwargs.
    """
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(_marked_replies(PROTOCOLS[combo], "note", stream=stream))
    sink = FakeSink()
    context = make_context(sink)
    conversation = ExchangeTrace(context.with_cycle(new_analytics_id()).with_exchange(new_analytics_id()))
    async with _stack(case, wire.transport, monkeypatch) as stack:
        completer = _ClientLastWordsCompleter(
            stack.inner.inner,
            stream=stream,
            options=_options(case),
            client_kwargs={TRAJECTORY_EXCHANGE_KWARG: conversation},
        )
        with trajectory_scope(context):
            note = await completer.complete_last_words(case.messages(), "Write the note.", max_output_tokens=512)

    assert note == LastWordsCompletion("Sunny for note.")
    started = sink.only(EventType.MODEL_EXCHANGE_STARTED)
    finished = sink.only(EventType.MODEL_EXCHANGE_FINISHED)
    assert sink.event_types == [
        EventType.MODEL_EXCHANGE_STARTED,
        EventType.MODEL_REQUEST_PREPARED,
        EventType.MODEL_REQUEST_HEADERS_RECEIVED,
        EventType.MODEL_EXCHANGE_FINISHED,
    ]
    prepared = sink.only(EventType.MODEL_REQUEST_PREPARED)
    received = sink.only(EventType.MODEL_REQUEST_HEADERS_RECEIVED)
    assert prepared.operation_id == received.operation_id == started.operation_id
    assert prepared.actor == received.actor == started.actor
    assert prepared.payload["request_attempt_id"] == received.payload["request_attempt_id"]
    assert finished.payload["request_attempt_id"] == prepared.payload["request_attempt_id"]
    for event in (started, finished):
        assert (event.actor.kind, event.actor.role) == ("side_call", "completer")
        assert event.operation_id == started.operation_id
        assert event.parent_operation_id == context.run_operation_id
        assert event.turn_id == context.turn_id
    assert started.operation_id != conversation.context.exchange_operation_id
    assert started.payload["stream"] is stream
    assert finished.payload["response_id"] == _RESPONSE_IDS[PROTOCOLS[combo]].format(marker="note")


# ---------------------------------------------------------------------------
# Concurrent acquisitions keep their own exchange traces
# ---------------------------------------------------------------------------


class _HeldWire:
    """Answer each request by the marker its body carries, only once the test releases them."""

    def __init__(self, replies: Mapping[str, Reply]) -> None:
        self._replies = dict(replies)
        self.arrived: list[str] = []
        self.release = asyncio.Event()
        self.transport = httpx.MockTransport(self._handle)

    async def _handle(self, request: httpx.Request) -> httpx.Response:
        body = request.content.decode("utf-8")
        marker = next(marker for marker in self._replies if marker in body)
        self.arrived.append(marker)
        await self.release.wait()
        reply = self._replies.pop(marker)
        return httpx.Response(reply.status, headers=list(reply.headers), content=reply.body, request=request)


def _marked_replies(protocol: str, marker: str, *, stream: bool) -> tuple[Reply, ...]:
    text = f"Sunny for {marker}."
    if protocol == "cc":
        return cc_replies([cc_text(text, response_id=f"chatcmpl-{marker}")], stream=stream)
    if protocol == "responses":
        response = resp_response(response_id=f"resp_{marker}", output=[resp_message(f"msg_{marker}", text)])
        return resp_replies([response], stream=stream)
    return anth_replies([anth_text(text, message_id=f"msg_{marker}")], stream=stream)


@pytest.mark.parametrize("combo", COMBOS)
@pytest.mark.parametrize("consumer", ["completer", "one_shot"])
@pytest.mark.parametrize("error_type", [RuntimeError, StopAsyncIteration])
async def test_update_callback_failure_releases_the_response(
    combo: str, consumer: str, error_type: type[Exception], monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=True)
    reply = _marked_replies(PROTOCOLS[combo], "note", stream=True)[0]
    body = _StalledBody(reply.body)
    response = httpx.Response(reply.status, headers=list(reply.headers), stream=body)
    failure = error_type("progress callback failed")

    def handle(request: httpx.Request) -> httpx.Response:
        response.request = request
        return response

    async def observe(update: ChatResponseUpdate) -> None:
        if any(content.text for content in update.contents):
            assert not body.closed
            raise failure

    async with _stack(case, httpx.MockTransport(handle), monkeypatch) as stack:
        options = _options(case)
        try:
            with pytest.raises(error_type) as raised:
                if consumer == "completer":
                    completer = _ClientLastWordsCompleter(
                        stack.inner.inner, stream=True, options=options, client_kwargs={}
                    )
                    await completer.complete_last_words_with_updates(
                        case.messages(), "Write the note", max_output_tokens=512, on_update=observe
                    )
                else:
                    await get_final_response(stack, case.messages(), stream=True, options=options, on_update=observe)
            assert raised.value is failure
            assert body.closed
            assert response.is_closed
        finally:
            await response.aclose()


_RESPONSE_IDS = {
    "cc": "chatcmpl-{marker}",
    "responses": "resp_{marker}",
    "anthropic": "msg_{marker}",
}


@pytest.mark.parametrize(
    ("protocol", "combo"), [("cc", "openai_cc"), ("responses", "openai_responses"), ("anthropic", "anthropic")]
)
@MODES
async def test_concurrent_requests_on_one_client_keep_their_own_exchange_traces(
    protocol: str, combo: str, stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both requests are in flight together; each trace's events land in its own sink with its own response."""
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    markers = ("alpha", "beta")
    wire = _HeldWire({marker: _marked_replies(protocol, marker, stream=stream)[0] for marker in markers})
    sinks = {marker: FakeSink() for marker in markers}

    async with _stack(case, wire.transport, monkeypatch) as stack:
        client = stack.inner.inner
        options = _options(case)

        async def acquire(marker: str) -> None:
            context = make_context(sinks[marker]).with_cycle(new_analytics_id()).with_exchange(new_analytics_id())
            with trajectory_scope(context):
                result = client._inner_get_response(
                    messages=[Message("user", [f"Weather for {marker}?"])],
                    stream=stream,
                    options=options,
                    **{TRAJECTORY_EXCHANGE_KWARG: ExchangeTrace(context)},
                )
                await _land(result, stream=stream)

        tasks = [asyncio.create_task(acquire(marker)) for marker in markers]
        try:
            await wait_for(
                lambda: len(wire.arrived) == len(markers) or any(task.done() for task in tasks),
                timeout=ENGINE_TEST_WAIT_TIMEOUT,
                description="both requests in flight",
            )
            for task in tasks:
                if task.done():
                    await task
            assert sorted(wire.arrived) == list(markers)
            wire.release.set()
            await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    for marker, sink in sinks.items():
        started = sink.only(EventType.MODEL_EXCHANGE_STARTED)
        finished = sink.only(EventType.MODEL_EXCHANGE_FINISHED)
        assert finished.operation_id == started.operation_id
        assert finished.payload["response_id"] == _RESPONSE_IDS[protocol].format(marker=marker)


# ---------------------------------------------------------------------------
# Telemetry spans
# ---------------------------------------------------------------------------

# What each protocol's chat span adds for the grid's first and second turn.
_CHAT_SPAN_TURNS: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {
    "cc": (
        {
            "gen_ai.response.id": "chatcmpl-golden-1",
            "gen_ai.response.finish_reasons": '["tool_calls"]',
            "gen_ai.usage.cache_read.input_tokens": 8,
            "gen_ai.usage.input_tokens": 40,
            "gen_ai.usage.output_tokens": 12,
            "gen_ai.usage.reasoning.output_tokens": 5,
        },
        {
            "gen_ai.response.id": "chatcmpl-golden-2",
            "gen_ai.response.finish_reasons": '["stop"]',
            "gen_ai.usage.input_tokens": 70,
            "gen_ai.usage.output_tokens": 9,
        },
    ),
    "responses": (
        {
            "gen_ai.response.id": "resp_golden_1",
            "gen_ai.usage.cache_read.input_tokens": 8,
            "gen_ai.usage.input_tokens": 40,
            "gen_ai.usage.output_tokens": 12,
            "gen_ai.usage.reasoning.output_tokens": 5,
        },
        {
            "gen_ai.response.id": "resp_golden_2",
            "gen_ai.usage.cache_read.input_tokens": 0,
            "gen_ai.usage.input_tokens": 70,
            "gen_ai.usage.output_tokens": 9,
            "gen_ai.usage.reasoning.output_tokens": 0,
        },
    ),
    "anthropic": (
        {
            "gen_ai.response.id": "msg_golden_1",
            "gen_ai.response.finish_reasons": '["tool_calls"]',
            "gen_ai.usage.cache_creation.input_tokens": 6,
            "gen_ai.usage.cache_read.input_tokens": 8,
            "gen_ai.usage.input_tokens": 54,
            "gen_ai.usage.output_tokens": 12,
        },
        {
            "gen_ai.response.id": "msg_golden_2",
            "gen_ai.response.finish_reasons": '["stop"]',
            "gen_ai.usage.cache_creation.input_tokens": 0,
            "gen_ai.usage.cache_read.input_tokens": 0,
            "gen_ai.usage.input_tokens": 70,
            "gen_ai.usage.output_tokens": 9,
        },
    ),
}
_TOOL_CALL_IDS = {"cc": "call_lookup_1", "responses": "call_lookup_1", "anthropic": "toolu_golden_1"}
_TOOL_DURATION = "chrys.function.invocation.duration"


def _chat_span(provider_name: str, server_address: str, turn: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": provider_name,
        "gen_ai.request.choice.count": 1,
        "gen_ai.request.model": "golden-model",
        "gen_ai.response.model": "golden-model-2026",
        "server.address": server_address,
        **turn,
    }


@pytest.fixture
def finished_spans(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer("contracts")
    monkeypatch.setattr(
        instrumentation, "get_tracer", mock.create_autospec(instrumentation.get_tracer, return_value=tracer)
    )
    monkeypatch.setattr(TELEMETRY_GATE, "enabled", True)
    monkeypatch.setattr(TELEMETRY_GATE, "sensitive_data", False)
    yield exporter
    provider.shutdown()


@pytest.mark.parametrize("combo", COMBOS)
@MODES
@pytest.mark.parametrize("layer", ["wire", "stack"])
async def test_chat_and_tool_spans_carry_the_exact_attributes(
    combo: str, stream: bool, layer: str, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies if layer == "stack" else case.replies[:1])
    async with _stack(case, wire.transport, monkeypatch) as stack:
        client = stack if layer == "stack" else stack.inner.inner
        await _land(client.get_response(case.messages(), stream=stream, options=_options(case)), stream=stream)

    protocol = PROTOCOLS[combo]
    provider_name, *_, server_address = TRAITS[combo]
    first, second = _CHAT_SPAN_TURNS[protocol]
    expected = [("chat golden-model", _chat_span(provider_name, server_address, first))]
    if layer == "stack":
        lookup = {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.call.id": _TOOL_CALL_IDS[protocol],
            "gen_ai.tool.description": "Look up the weather in a city.",
            "gen_ai.tool.name": "lookup",
            "gen_ai.tool.type": "function",
        }
        expected += [
            ("execute_tool lookup", lookup),
            ("chat golden-model", _chat_span(provider_name, server_address, second)),
        ]

    spans = finished_spans.get_finished_spans()
    assert [
        (span.name, {key: value for key, value in (span.attributes or {}).items() if key != _TOOL_DURATION})
        for span in spans
    ] == expected
    assert [(span.kind, span.status.status_code, list(span.events)) for span in spans] == [
        (SpanKind.INTERNAL, StatusCode.UNSET, [])
    ] * len(expected)
    # The tool span alone measures its invocation.
    assert [type((span.attributes or {}).get(_TOOL_DURATION)) for span in spans] == [
        float if name == "execute_tool lookup" else type(None) for name, _ in expected
    ]


async def test_tuned_request_options_add_no_span_attributes(
    finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Sampling, seed, stop and output-cap options stay off the chat span; its address is the profile's base URL."""
    pin_wire_inputs(monkeypatch)
    case = CASES["openai_cc_tuned_send"]
    async with _stack(case, ScriptedWire(case.replies[:1]).transport, monkeypatch) as stack:
        await stack.inner.inner.get_response(case.messages(), options=_options(case))

    (span,) = finished_spans.get_finished_spans()
    first, _ = _CHAT_SPAN_TURNS["cc"]
    assert dict(span.attributes or {}) == _chat_span("openai", "https://llm.example.test/v1/", first)


# ---------------------------------------------------------------------------
# Request model and headers
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("combo", COMBOS)
@MODES
@pytest.mark.parametrize(
    ("model", "header", "call_fields"),
    [
        ("org%2Fmodel", "org%2Fmodel", {}),
        ("gateway-中文", "gateway-%E4%B8%AD%E6%96%87", {}),
        ("A\u3000B\u200dC", "A%E3%80%80B%E2%80%8DC", {}),
        ("unknown", "unknown", {}),
        ("option", "option", {"extra_body": {"model": "nested"}}),
    ],
    ids=["ascii", "unicode", "space-and-joiner", "literal-unknown", "call-fields"],
)
async def test_model_header_and_traces_follow_the_sdk_extra_body_override(
    combo: str,
    stream: bool,
    model: str,
    header: str,
    call_fields: dict[str, Any],
    finished_spans: InMemorySpanExporter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies)
    options = {**_options(case), "model": "top-level", "extra_body": {"model": model}}
    # Only Messages copies call fields into the request before the SDK merge.
    if combo == "anthropic" and call_fields:
        model = header = "nested"
    sink = FakeSink()
    context = make_context(sink).with_cycle(new_analytics_id()).with_exchange(new_analytics_id())
    context = context.with_exchange_facts({"request_model": case.profile().model_id})
    async with _stack(case, wire.transport, monkeypatch) as stack:
        with trajectory_scope(context):
            result = stack.inner.inner.get_response(
                case.messages(),
                stream=stream,
                options=options,
                client_kwargs={**call_fields, TRAJECTORY_EXCHANGE_KWARG: ExchangeTrace(context)},
            )
            await _land(result, stream=stream)

    (sent,) = wire.requests
    assert json.loads(sent.content)["model"] == model
    assert sent.headers.get_list(MODEL_ID_HEADER) == [header]
    assert sink.only(EventType.MODEL_EXCHANGE_STARTED).payload["request_model"] == model
    finished = sink.only(EventType.MODEL_EXCHANGE_FINISHED).payload
    assert finished["request_model"] == model
    assert finished["response_model"] == "golden-model-2026"
    (span,) = finished_spans.get_finished_spans()
    assert (span.attributes or {})["gen_ai.request.model"] == model
    assert span.name == f"chat {model}"


@MODES
@pytest.mark.parametrize("model", [None, "", 42, "bad\udcff", "bad\x00id", "模型\u3000"])
async def test_invalid_extra_body_model_neither_sends_nor_reports_the_top_level_model(
    stream: bool, model: object, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans

    pin_wire_inputs(monkeypatch)
    case = _case("openai_cc", stream=stream)
    wire = ScriptedWire(case.replies)
    sink = FakeSink()
    context = make_context(sink).with_cycle(new_analytics_id()).with_exchange(new_analytics_id())
    context = context.with_exchange_facts({"request_model": case.profile().model_id})
    trace = ExchangeTrace(context)
    async with _stack(case, wire.transport, monkeypatch) as stack:
        with trajectory_scope(context), pytest.raises(ValueError, match=r"extra_body\.model|Model ID"):
            result = stack.inner.inner.get_response(
                case.messages(),
                stream=stream,
                options={"model": "top-level", "extra_body": {"model": model}},
                client_kwargs={TRAJECTORY_EXCHANGE_KWARG: trace},
            )
            await _land(result, stream=stream)

    assert not wire.requests
    (span,) = finished_spans.get_finished_spans()
    encode_spans([span]).SerializeToString()
    assert (span.attributes or {})["gen_ai.request.model"] == "unknown"
    assert span.name == "chat unknown"
    # A forwarded exchange is closed by the loop after the client rejects the request.
    trace.finished(outcome=ExchangeOutcome.ERROR)
    assert "request_model" not in sink.only(EventType.MODEL_EXCHANGE_STARTED).payload
    assert "request_model" not in sink.only(EventType.MODEL_EXCHANGE_FINISHED).payload


@pytest.mark.parametrize("combo", COMBOS)
@MODES
async def test_agent_and_chat_spans_follow_the_same_wire_model(
    combo: str, stream: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(_marked_replies(PROTOCOLS[combo], "route", stream=stream))
    options = {"model": "ignored", "extra_body": {"model": "override"}}
    # Only Messages applies the call's extra_body before sending the request.
    expected = "call" if combo == "anthropic" else "override"
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        result = agent.run("Hello", options=options, stream=stream, client_kwargs={"extra_body": {"model": "call"}})
        await _land(result, stream=stream)

    (sent,) = wire.requests
    assert json.loads(sent.content)["model"] == expected
    chat, invocation = finished_spans.get_finished_spans()
    assert (chat.name, invocation.name) == (f"chat {expected}", "invoke_agent test")
    assert (
        (invocation.attributes or {})["gen_ai.request.model"]
        == (chat.attributes or {})["gen_ai.request.model"]
        == expected
    )


@MODES
async def test_rejected_model_never_reaches_agent_telemetry(
    stream: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    wire = ScriptedWire(case.replies)
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        with pytest.raises(ValueError, match="Model ID"):
            result = agent.run("Hello", options={"extra_body": {"model": "bad\udcff"}}, stream=stream)
            await _land(result, stream=stream)
    assert not wire.requests
    chat, invocation = finished_spans.get_finished_spans()
    assert (chat.attributes or {})["gen_ai.request.model"] == "unknown"
    assert (invocation.attributes or {})["gen_ai.request.model"] == "unknown"


@MODES
@pytest.mark.parametrize("combo", ["openai_cc", "anthropic"])
@pytest.mark.parametrize("model", [None, "", 42, "bad\x00id", "bad\udcff"])
async def test_bare_codecs_validate_model_before_sdk_dispatch(
    stream: bool, combo: str, model: object, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies)
    async with _stack(case, wire.transport, monkeypatch) as stack:
        configured = stack.inner.inner
        bare = type(configured).from_sdk_client(configured.sdk_client, model=configured.model)
        override = {"extra_body": {"model": model}}
        with pytest.raises(ValueError, match=r"extra_body\.model|Model ID"):
            result = bare.get_response(
                case.messages(),
                stream=stream,
                options={} if combo == "anthropic" else override,
                client_kwargs=override if combo == "anthropic" else {},
            )
            await _land(result, stream=stream)
    assert not wire.requests


@MODES
@pytest.mark.parametrize("combo", ["openai_responses", "openai_cc", "anthropic"])
async def test_nested_model_wins_before_sdk_inspects_the_named_argument(
    combo: str, stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies)
    options = {"model": {"invalid": True}, "extra_body": {"model": "effective"}}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        await _land(stack.inner.inner.get_response(case.messages(), options=options, stream=stream), stream=stream)
    (sent,) = wire.requests
    assert json.loads(sent.content)["model"] == sent.headers[MODEL_ID_HEADER] == "effective"
    assert options["model"] == {"invalid": True}


@MODES
@pytest.mark.parametrize("combo", ["openai_responses", "openai_cc", "anthropic"])
@pytest.mark.parametrize("model", [42, True, False, 0, [], {"alias": "m"}])
async def test_non_string_model_is_rejected_before_creation(
    combo: str, stream: bool, model: object, monkeypatch: pytest.MonkeyPatch, finished_spans: InMemorySpanExporter
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies)
    options: dict[str, Any] = {"model": model}
    if combo == "openai_responses":
        options.update(background=True, store=True)
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        with pytest.raises(ValueError, match="Model ID"):
            await _land(agent.run("Hello", options=options, stream=stream), stream=stream)
    assert not wire.requests
    assert [(s.attributes or {})["gen_ai.request.model"] for s in finished_spans.get_finished_spans()] == [
        "unknown",
        "unknown",
    ]


@MODES
@pytest.mark.parametrize("bad_options", [{"extra_body": {"model": None}}, {"model": "bad\x00id"}, {"model": False}])
async def test_invalid_followup_model_is_rejected_before_polling_for_tools(
    stream: bool, bad_options: dict[str, Any], monkeypatch: pytest.MonkeyPatch, finished_spans: InMemorySpanExporter
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    wire = ScriptedWire(resp_replies(resp_weather_turns(), stream=stream))
    token = {"response_id": "resp_golden_1", "request_model": "original"}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test", tools=case.options()["tools"])
        with pytest.raises(ValueError, match=r"extra_body\.model|Model ID"):
            result = agent.run("Weather?", options={"continuation_token": token, **bad_options}, stream=stream)
            await _land(result, stream=stream)
    assert not wire.requests
    assert [s.name for s in finished_spans.get_finished_spans()] == ["chat unknown", "invoke_agent test"]


@MODES
@pytest.mark.parametrize("conversation", [False, True], ids=["response", "conversation"])
@pytest.mark.parametrize(
    "resume",
    [
        {},
        {"extra_body": {"model": "other"}},
        {"extra_body": {"model": "other", "previous_response_id": "resp_old", "user": "keep"}},
        {"extra_body": {"previous_response_id": None}},
        {"conversation": "conv_old", "extra_body": {"conversation_id": "resp_old", "conversation": {"id": "conv_old"}}},
    ],
    ids=["token-only", "changed", "stale", "cleared", "aliases"],
)
async def test_tool_result_continues_the_retrieved_response_on_its_original_model(
    stream: bool,
    conversation: bool,
    resume: dict[str, Any],
    finished_spans: InMemorySpanExporter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    turns = resp_weather_turns()
    if conversation:
        turns[0]["conversation"] = {"id": "conv_live"}
    wire = ScriptedWire(resp_replies(turns, stream=stream))
    token = {"response_id": "resp_golden_1", "request_model": "original"}
    options = {"store": True, "continuation_token": token, **resume}
    original_options = json.dumps(options)
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test", tools=case.options()["tools"])
        await _land(agent.run("Weather?", options=options, stream=stream), stream=stream)

    poll, result = wire.requests
    assert (poll.method, result.method) == ("GET", "POST")
    assert poll.headers[MODEL_ID_HEADER] == result.headers[MODEL_ID_HEADER] == "original"
    body = json.loads(result.content)
    assert body["model"] == "original" and "conversation_id" not in body
    if conversation:
        assert body["conversation"] == "conv_live" and "previous_response_id" not in body
    else:
        assert body["previous_response_id"] == token["response_id"] and "conversation" not in body
    assert body.get("user") == resume.get("extra_body", {}).get("user")
    assert [item["type"] for item in body["input"]] == ["function_call_output"]
    assert [s.name for s in finished_spans.get_finished_spans()] == [
        "chat original",
        "execute_tool lookup",
        "chat original",
        "invoke_agent test",
    ]
    assert json.dumps(options) == original_options


@MODES
async def test_unstored_tool_call_after_extra_body_previous_response_id(
    stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    wire = ScriptedWire(resp_replies(resp_weather_turns(), stream=stream))
    options = {"store": False, "extra_body": {"model": "gateway", "previous_response_id": "resp_prior"}}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test", tools=case.options()["tools"])
        await _land(agent.run("Weather?", options=options, stream=stream), stream=stream)

    first, followup = wire.requests
    for request in (first, followup):
        body = json.loads(request.content)
        assert body["previous_response_id"] == "resp_prior" and body["store"] is False
        assert body["model"] == request.headers[MODEL_ID_HEADER] == "gateway"
    # Only the earlier response is stored. The new call must accompany its result.
    assert [(item["type"], item["call_id"]) for item in json.loads(followup.content)["input"] if "call_id" in item] == [
        ("function_call", "call_lookup_1"),
        ("function_call_output", "call_lookup_1"),
    ]


@MODES
@pytest.mark.parametrize("nested", [False, True], ids=["top-level", "extra-body"])
async def test_resume_after_disabling_storage_keeps_only_the_inflight_route(
    stream: bool, nested: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    first, last = resp_weather_turns()
    # The second call was never stored. The final POST must replay that
    # call between the two results, without re-executing either tool.
    middle = resp_response(response_id="resp_local", output=[resp_function_call("fc_2", "call_lookup_2")])
    turns = [first, middle, last]
    queued = {**turns[0], "status": "queued", "output": [], "usage": None}
    wire = ScriptedWire(
        [
            json_reply(queued),
            json_reply(queued),
            *resp_replies(turns, stream=stream),
            *_marked_replies("responses", "fresh", stream=stream),
        ]
    )
    async with _stack(case, wire.transport, monkeypatch) as stack:
        codec = stack.inner.inner
        created = await codec.get_response(
            case.messages(), options={"store": True, "background": True, "extra_body": {"model": "original"}}
        )
        token = json.loads(json.dumps(created.continuation_token))
        extra: dict[str, Any] = {"model": "changed", "previous_response_id": "stale"}
        if nested:
            extra["store"] = False
        options = {"continuation_token": token, "store": nested, "extra_body": extra}
        original = json.dumps(options)
        pending = await codec.get_response(case.messages(), options=options)
        assert pending.continuation_token == token
        agent = Agent(client=stack, name="test", tools=case.options()["tools"])
        session = agent.create_session()
        # Streaming may have mirrored the handle before the disconnect.
        if stream:
            session.service_session_id = token["response_id"]
            session.service_session_model = "original"
        await _land(agent.run("Weather?", session=session, options=options, stream=stream), stream=stream)
        assert session.service_session_id is None and session.service_session_model is None
        await _land(agent.run("Next", session=session, options={"model": "changed"}, stream=stream), stream=stream)
    assert json.dumps(options) == original
    assert [r.method for r in wire.requests] == ["POST", "GET", "GET", "POST", "POST", "POST"]
    assert [r.headers[MODEL_ID_HEADER] for r in wire.requests] == ["original"] * 5 + ["changed"]
    body = json.loads(wire.requests[3].content)
    assert body["model"] == "original" and body["store"] is False
    assert body["previous_response_id"] == token["response_id"]
    assert [item["type"] for item in body["input"]] == ["function_call_output"]
    followup = json.loads(wire.requests[4].content)
    assert followup["previous_response_id"] == token["response_id"]
    assert followup["model"] == "original" and followup["store"] is False
    assert [(item["type"], item["call_id"]) for item in followup["input"]] == [
        ("function_call_output", "call_lookup_1"),
        ("function_call", "call_lookup_2"),
        ("function_call_output", "call_lookup_2"),
    ]
    assert "previous_response_id" not in json.loads(wire.requests[-1].content)
    assert [s.name for s in finished_spans.get_finished_spans()].count("execute_tool lookup") == 2


@MODES
@pytest.mark.parametrize("nested", [False, True], ids=["top-level", "extra-body"])
async def test_storage_opt_out_replays_available_history_before_new_tools(
    stream: bool, nested: bool, monkeypatch: pytest.MonkeyPatch, finished_spans: InMemorySpanExporter
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    wire = ScriptedWire(
        [
            *_marked_replies("responses", "first", stream=stream),
            *resp_replies(resp_weather_turns(), stream=stream),
            *_marked_replies("responses", "next", stream=stream),
        ]
    )
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test", tools=case.options()["tools"])
        session = agent.create_session()
        await _land(
            agent.run("Hi", session=session, options={"store": True, "model": "old"}, stream=stream), stream=stream
        )
        options = {"model": "new", "store": nested, "extra_body": {"store": False} if nested else {}}
        for text in ("Weather?", "Next"):
            await _land(agent.run(text, session=session, options=options, stream=stream), stream=stream)
            assert session.service_session_id is session.service_session_model is None

    for req in wire.requests[1:]:
        body = json.loads(req.content)
        assert body["store"] is False and "previous_response_id" not in body
        assert body["model"] == req.headers[MODEL_ID_HEADER] == "new"
        assert str(body["input"]).count("Sunny for first") == 1
    for req in wire.requests[2:]:
        assert [item["type"] for item in json.loads(req.content)["input"] if "call_id" in item] == [
            "function_call",
            "function_call_output",
        ]
    for span in finished_spans.get_finished_spans()[2:]:
        if span.name.startswith(("invoke_agent", "chat")):
            assert (span.attributes or {})["gen_ai.request.model"] == "new"
            assert "gen_ai.conversation.id" not in (span.attributes or {})


@MODES
@pytest.mark.parametrize("layer", ["codec", "stack", "agent"])
@pytest.mark.parametrize("source", ["openai_cc", "openai_responses", "anthropic", "poll"])
@pytest.mark.parametrize("enabled", [False, True])
async def test_route_snapshot_precedes_await(
    stream: bool,
    layer: str,
    source: str,
    enabled: bool,
    finished_spans: InMemorySpanExporter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pin_wire_inputs(monkeypatch)
    monkeypatch.setattr(TELEMETRY_GATE, "enabled", enabled)
    combo = "openai_responses" if source == "poll" else source
    case = _case(combo, stream=stream)
    wire = ScriptedWire(_marked_replies(PROTOCOLS[combo], "route", stream=stream))
    token = {"response_id": "resp_one", "request_model": "before"}
    extra = {"model": "before"}
    options: dict[str, Any] = {"extra_body": extra}
    kwargs: dict[str, Any] = {}
    if source == "poll":
        options["continuation_token"] = token
    if source == "anthropic":
        kwargs, options = options, {}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        if layer == "agent":
            result = Agent(client=stack, name="test").run("Hi", options=options, client_kwargs=kwargs, stream=stream)
        else:
            client = stack if layer == "stack" else stack.inner.inner
            result = client.get_response(case.messages(), options=options, client_kwargs=kwargs, stream=stream)
        token.update(response_id="resp_two", request_model="after")
        extra["model"] = "after"
        await _land(result, stream=stream)
    (request,) = wire.requests
    if source == "poll":
        assert request.method == "GET" and request.url.path.endswith("/resp_one")
    else:
        assert json.loads(request.content)["model"] == "before"
    assert request.headers[MODEL_ID_HEADER] == "before"
    spans = finished_spans.get_finished_spans()
    assert len(spans) == (1 + (layer == "agent") if enabled else 0)
    assert all((s.attributes or {})["gen_ai.request.model"] == "before" for s in spans)


@MODES
async def test_replay_drops_old_route_from_agent_span(
    stream: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.kernel.context_delivery import ContextDelivery

    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    wire = ScriptedWire(
        [
            *_marked_replies("responses", "first", stream=stream),
            *_marked_replies("responses", "next", stream=stream),
        ]
    )
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        session = agent.create_session()
        await _land(
            agent.run("First", options={"store": True, "extra_body": {"model": "old"}}, session=session, stream=stream),
            stream=stream,
        )
        assert session.service_session_id == "resp_first" and session.service_prefix is None
        session.context_delivery = ContextDelivery()
        session.context_delivery.stage(("main", "tests", "latest"), "update")
        await _land(
            agent.run("Next", options={"store": True, "model": "new"}, session=session, stream=stream), stream=stream
        )
    body = json.loads(wire.requests[-1].content)
    assert "previous_response_id" not in body and "Sunny for first" in str(body["input"])
    assert body["model"] == wire.requests[-1].headers[MODEL_ID_HEADER] == "new"
    for span in finished_spans.get_finished_spans()[-2:]:
        assert (span.attributes or {})["gen_ai.request.model"] == "new"
        assert "gen_ai.conversation.id" not in (span.attributes or {})


@MODES
@pytest.mark.parametrize("combo", ["openai_cc", "openai_responses", "anthropic"])
async def test_call_model_does_not_collide_with_telemetry(
    combo: str, stream: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(_marked_replies(PROTOCOLS[combo], "route", stream=stream))
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        result = agent.run("Hi", options={"model": "option"}, client_kwargs={"model": "call"}, stream=stream)
        await _land(result, stream=stream)
    expected = "call" if combo == "anthropic" else "option"
    assert json.loads(wire.requests[0].content)["model"] == wire.requests[0].headers[MODEL_ID_HEADER] == expected
    assert [(s.attributes or {})["gen_ai.request.model"] for s in finished_spans.get_finished_spans()] == [expected] * 2


@MODES
@pytest.mark.parametrize("clear", [False, True], ids=["session-over-default", "explicit-null"])
async def test_agent_span_uses_the_same_conversation_as_the_request(
    stream: bool, clear: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    reply = resp_response(response_id="resp_live", output=[resp_message("msg_1", "Hi.")])
    wire = ScriptedWire(resp_replies([reply, reply], stream=stream))
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        session = agent.create_session()
        await _land(agent.run("Hi", session=session, options={"model": "first"}, stream=stream), stream=stream)
        options: dict[str, Any] = {"extra_body": {"model": "second"}}
        if clear:
            options["conversation_id"] = None
        else:
            agent.default_options["conversation_id"] = "resp_default"
        await _land(agent.run("More", session=session, options=options, stream=stream), stream=stream)

    body = json.loads(wire.requests[-1].content)
    expected = "second" if clear else "first"
    assert body.get("previous_response_id") == (None if clear else "resp_live")
    agent_span = finished_spans.get_finished_spans()[-1]
    assert (agent_span.attributes or {}).get("gen_ai.conversation.id") == body.get("previous_response_id")
    assert body["model"] == wire.requests[-1].headers[MODEL_ID_HEADER] == expected
    assert [(s.attributes or {})["gen_ai.request.model"] for s in finished_spans.get_finished_spans()[-2:]] == [
        expected,
        expected,
    ]


@MODES
@pytest.mark.parametrize("handle", ["resp_initial", "conv_initial"])
async def test_stored_response_model_is_scoped_to_the_live_handle(
    stream: bool, handle: str, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    first = resp_response(response_id="resp_initial", output=[resp_message("msg_1", "Hi.")])
    if handle.startswith("conv_"):
        first["conversation"] = {"id": handle}
    wire = ScriptedWire(resp_replies([first, first, first], stream=stream))
    changed = {"store": True, "extra_body": {"model": "new", "user": "keep"}}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        session = agent.create_session()
        for i, options in enumerate([{"store": True, "extra_body": {"model": "first"}}, changed, changed]):
            if i == 2:
                session.service_session_id = None
            await _land(agent.run("Hello", session=session, options=options, stream=stream), stream=stream)

    bodies = [json.loads(r.content) for r in wire.requests]
    key = "conversation" if handle.startswith("conv_") else "previous_response_id"
    assert bodies[1][key] == handle and bodies[1]["user"] == "keep" and key not in bodies[2]
    assert [b["model"] for b in bodies] == ["first", "first", "new"]
    assert [r.headers[MODEL_ID_HEADER] for r in wire.requests] == ["first", "first", "new"]
    assert [(s.attributes or {})["gen_ai.request.model"] for s in finished_spans.get_finished_spans()] == [
        "first",
        "first",
        "first",
        "first",
        "new",
        "new",
    ]
    assert changed["extra_body"] == {"model": "new", "user": "keep"}


@MODES
@pytest.mark.parametrize("direct", [False, True], ids=["agent-with-codec", "tool-loop"])
async def test_stable_conversation_id_retains_its_route_across_client_entry_points(
    stream: bool, direct: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    reply = resp_response(response_id="resp_1", output=[resp_message("msg_1", "Hi.")])
    reply["conversation"] = {"id": "conv_live"}
    wire = ScriptedWire(resp_replies([reply, reply], stream=stream))
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack.inner.inner, name="test")
        session = agent.create_session()
        session.service_session_id = "conv_live"
        for model in ("original", "other"):
            options = {"store": True, "extra_body": {"model": model}}
            if direct:
                result = stack.get_response(
                    case.messages(),
                    options={**options, "conversation_id": session.service_session_id},
                    client_kwargs={"session": session},
                    stream=stream,
                )
            else:
                result = agent.run("Hello", session=session, options=options, stream=stream)
            await _land(result, stream=stream)

    assert [r.headers[MODEL_ID_HEADER] for r in wire.requests] == ["original", "original"]
    assert [json.loads(r.content)["model"] for r in wire.requests] == ["original", "original"]


@MODES
@pytest.mark.parametrize("combo", ["openai_responses", "deepseek_responses"])
async def test_unusable_token_does_not_name_the_model_in_telemetry(
    combo: str, stream: bool, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(_marked_replies("responses", "fresh", stream=stream))
    token = {"response_id": "resp_old", "request_model": "stale"}
    options = {"continuation_token": token, "extra_body": {"model": "current"}}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        agent = Agent(client=stack, name="test")
        session = agent.create_session()
        if combo == "deepseek_responses":
            with pytest.raises(ChatClientInvalidRequestException, match="continuation_token"):
                await _land(agent.run("Hello", session=session, options=options, stream=stream), stream=stream)
            assert not wire.requests
        else:
            session.invalidate_service_state(["resp_old"])
            await _land(agent.run("Hello", session=session, options=options, stream=stream), stream=stream)
            (sent,) = wire.requests
            assert sent.method == "POST" and sent.headers[MODEL_ID_HEADER] == "current"

    assert [(s.attributes or {})["gen_ai.request.model"] for s in finished_spans.get_finished_spans()] == [
        "current"
    ] * 2
    assert options["continuation_token"] == token


@MODES
@pytest.mark.parametrize("creation_model", [{}, {"model": ""}], ids=["default", "empty"])
async def test_resume_keeps_the_default_route_when_the_new_options_change(
    stream: bool, creation_model: dict[str, str], finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    answer = resp_response(response_id="resp_bg", output=[resp_message("msg_1", "Hi.")])
    pending = {**answer, "status": "queued", "usage": None, "output": []}
    first = sse_reply(resp_events(answer)[:2]) if stream else json_reply(pending)
    wire = ScriptedWire([first, *resp_replies([answer], stream=stream)])
    options = {"background": True, "store": True, **creation_model}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        client = stack.inner.inner
        if stream:
            tokens = []
            with pytest.raises(ProviderResponseError, match="stream ended"):
                async for update in client.get_response(case.messages(), options=options, stream=True):
                    tokens.append(update.continuation_token)
            token = tokens[-1]
        else:
            token = (await client.get_response(case.messages(), options=options)).continuation_token
        resume = {"continuation_token": json.loads(json.dumps(token)), "extra_body": {"model": "other"}}
        result = Agent(client=stack, name="test").run("Hello", stream=stream, options=resume)
        await _land(result, stream=stream)

    assert [r.method for r in wire.requests] == ["POST", "GET"]
    assert [r.headers[MODEL_ID_HEADER] for r in wire.requests] == [case.profile().model_id] * 2
    assert [(s.attributes or {})["gen_ai.request.model"] for s in finished_spans.get_finished_spans()] == [
        case.profile().model_id
    ] * 3


@MODES
@pytest.mark.parametrize("resume", ["token-only", "changed-options", "legacy", "legacy-top-level"])
async def test_background_response_stays_on_the_creation_route(
    stream: bool, resume: str, finished_spans: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    answer = resp_response(response_id="resp_bg", output=[resp_message("msg_1", "Hi.")])
    queued = {**answer, "status": "queued", "output": [], "usage": None}
    wire = ScriptedWire([json_reply(queued), json_reply(queued), *resp_replies([answer], stream=stream)])
    options = {"background": True, "store": True, "model": "top", "extra_body": {"model": "route-中文"}}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        client = stack.inner.inner
        created = await client.get_response(case.messages(), options=options)
        token = json.loads(json.dumps(created.continuation_token))
        if resume == "legacy-top-level":
            poll_options = {"model": "route-中文", "continuation_token": {"response_id": token["response_id"]}}
        elif resume == "legacy":
            poll_options = {**options, "continuation_token": {"response_id": token["response_id"]}}
        else:
            poll_options = {"continuation_token": token}
            if resume == "changed-options":
                poll_options["extra_body"] = {"model": "other"}
        pending = await client.get_response(case.messages(), options=poll_options)
        result = client.get_response(
            case.messages(), stream=stream, options={"continuation_token": pending.continuation_token}
        )
        if stream:
            assert [update.model async for update in result if update.text] == ["route-中文"]
        response = await _land(result, stream=stream)

    assert response.model == "golden-model-2026"
    assert [r.method for r in wire.requests] == ["POST", "GET", "GET"]
    assert all(r.headers.get_list(MODEL_ID_HEADER) == ["route-%E4%B8%AD%E6%96%87"] for r in wire.requests)
    assert all(not r.content and r.url.path.endswith("/responses/resp_bg") for r in wire.requests[1:])
    assert [s.name for s in finished_spans.get_finished_spans()] == ["chat route-中文"] * 3


@MODES
@pytest.mark.parametrize("source", ["extra_body", "token"])
@pytest.mark.parametrize("model", [None, "", "bad\udcff", "bad\x00id"])
async def test_invalid_poll_model_never_reaches_the_default_route(
    source: str, model: object, stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case("openai_responses", stream=stream)
    wire = ScriptedWire(case.replies)
    options: dict[str, Any] = {"continuation_token": {"response_id": "resp_bg"}}
    if source == "token":
        options["continuation_token"]["request_model"] = model
    else:
        options["extra_body"] = {"model": model}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        with pytest.raises(ValueError, match=r"extra_body\.model|Model ID"):
            await _land(stack.inner.inner.get_response(case.messages(), stream=stream, options=options), stream=stream)
    assert not wire.requests


@pytest.mark.parametrize("combo", ["openai_responses", "deepseek_responses"])
@pytest.mark.parametrize("mode", ["delta", "complete", "served-header"])
async def test_responses_stream_falls_back_to_the_requested_model_until_the_service_names_one(
    combo: str, mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=True)
    events = resp_events(resp_response(response_id="resp_1", output=[resp_message("msg_1", "Hi.")]))
    if mode == "delta":
        events = [(name, data) for name, data in events if name == "response.output_text.delta"]
    reply = sse_reply(events)
    if mode == "served-header":
        reply = dataclasses.replace(reply, headers=(*reply.headers, ("x-ms-served-model", "served")))
    wire = ScriptedWire([reply])
    options = {"model": "top", "extra_body": {"model": "requested"}}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        stream = stack.inner.inner.get_response(case.messages(), stream=True, options=options)
        text_models = [update.model async for update in stream if update.text]
        response = await stream.get_final_response()

    assert text_models == ["served" if mode == "served-header" else "requested"]
    assert response.model == {"delta": "requested", "complete": "golden-model-2026", "served-header": "served"}[mode]


@pytest.mark.parametrize("combo", ["openai_cc", "openai_responses"])
@MODES
@pytest.mark.parametrize(("top", "model"), [("base", "ft:custom"), ("ft:custom", "base")])
async def test_bare_schema_strictness_follows_the_sdk_extra_body_override(
    combo: str, stream: bool, top: str, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    wire = ScriptedWire(case.replies)
    schema = {"type": "object", "properties": {"word": {"type": "string", "minLength": 2}}}
    options = {**_options(case), "model": top, "extra_body": {"model": model}, "response_format": schema}
    async with _stack(case, wire.transport, monkeypatch) as stack:
        await _land(stack.inner.inner.get_response(case.messages(), stream=stream, options=options), stream=stream)

    (sent,) = wire.requests
    body = json.loads(sent.content)
    assert body["model"] == model
    fmt = body["response_format"]["json_schema"] if combo == "openai_cc" else body["text"]["format"]
    if model == "ft:custom":
        assert "strict" not in fmt
        assert fmt["schema"] == schema
    else:
        assert fmt["strict"] is True
        assert fmt["schema"]["required"] == ["word"]


@pytest.mark.parametrize("combo", COMBOS)
async def test_the_user_agent_names_chrys_python_and_the_sdk(combo: str, monkeypatch: pytest.MonkeyPatch) -> None:
    import anthropic
    import openai

    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=False)
    reply = case.replies[0]
    user_agents: list[list[str]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        user_agents.append(request.headers.get_list("user-agent"))
        return httpx.Response(reply.status, headers=list(reply.headers), content=reply.body, request=request)

    async with _stack(case, httpx.MockTransport(handle), monkeypatch) as stack:
        await stack.inner.inner.get_response(case.messages(), options=_options(case))

    runtime = sys.version_info
    sdk = (
        f"AsyncAnthropic/Python {anthropic.__version__}"
        if case.provider == "anthropic"
        else f"AsyncOpenAI/Python {openai.__version__}"
    )
    assert user_agents == [[f"Chrys/{__version__} Python/{runtime.major}.{runtime.minor}.{runtime.micro} {sdk}"]]


# Headers each protocol's SDK sets itself, spelled in another case than the SDK's.
_SDK_HEADERS = {
    "cc": ("authorization", "openai-organization", "openai-project"),
    "responses": ("authorization", "openai-organization", "openai-project"),
    "anthropic": ("x-api-key", "Anthropic-Version"),
}


@pytest.mark.parametrize("combo", COMBOS)
async def test_a_profile_header_in_another_case_replaces_the_one_chrys_or_the_sdk_sets(
    combo: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Header names are case-insensitive: each goes out once, with the profile's value."""
    pin_wire_inputs(monkeypatch)
    names = ("user-agent", "x-client-name", *_SDK_HEADERS[PROTOCOLS[combo]])
    base = _case(combo, stream=False)
    case = dataclasses.replace(
        base,
        profile_fields={**base.profile_fields, "http_headers": json.dumps({name: f"profile {name}" for name in names})},
    )
    reply = case.replies[0]
    sent: list[list[tuple[str, list[str]]]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append([(name, request.headers.get_list(name)) for name in names])
        return httpx.Response(reply.status, headers=list(reply.headers), content=reply.body, request=request)

    async with _stack(case, httpx.MockTransport(handle), monkeypatch) as stack:
        await stack.inner.inner.get_response(case.messages(), options=_options(case))

    assert sent == [[(name, [f"profile {name}"]) for name in names]]


# ---------------------------------------------------------------------------
# Failed requests
# ---------------------------------------------------------------------------

# The protocol name an OpenAI SDK client's failure wrapper starts with.
_FAILURE_PREFIXES = {"cc": "Chat Completions", "responses": "Responses API"}


@pytest.mark.parametrize("combo", [combo for combo in COMBOS if PROTOCOLS[combo] != "anthropic"])
@MODES
@pytest.mark.parametrize(
    ("code", "wrapper", "says"),
    [
        (None, ChatClientException, "request failed"),
        ("content_filter", OpenAIContentFilterException, "request was blocked by a content filter"),
    ],
    ids=["rejected", "content-filter"],
)
async def test_a_failed_request_is_wrapped_under_the_protocol_name(
    combo: str,
    stream: bool,
    code: str | None,
    wrapper: type[ChatClientException],
    says: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The wrapper's text names the protocol and the provider error, never the client class."""
    pin_wire_inputs(monkeypatch)
    case = _case(combo, stream=stream)
    body = json.dumps({"error": {"message": "rejected", "type": "invalid_request_error", "code": code}})
    rejection = Reply(400, body.encode("utf-8"), (("content-type", "application/json"),))
    async with _stack(case, ScriptedWire([rejection]).transport, monkeypatch) as stack:
        with pytest.raises(ChatClientException) as raised:
            await _land(
                stack.inner.inner.get_response(case.messages(), stream=stream, options=_options(case)), stream=stream
            )

    assert type(raised.value) is wrapper
    assert raised.value.args[0] == f"{_FAILURE_PREFIXES[PROTOCOLS[combo]]} {says}: {raised.value.__cause__}"


# ---------------------------------------------------------------------------
# The SDK retry hooks Chrys overrides
# ---------------------------------------------------------------------------


def test_the_openai_sdk_sleeps_for_a_retry_inside_the_handler_that_caught_the_error() -> None:
    """Chrys's OpenAI guard reads the handled error with ``sys.exception()`` and forwards keywords only.

    So the hook must stay a coroutine taking keywords only, and every call
    site in ``request()`` must sit inside the ``except`` block that caught the
    error, the generic ``except Exception`` one included.
    """
    import openai._base_client

    sdk_client = openai._base_client.AsyncAPIClient
    hook = sdk_client._sleep_for_retry
    assert inspect.iscoroutinefunction(hook)
    parameters = list(inspect.signature(hook).parameters.values())[1:]
    assert parameters
    assert {parameter.kind for parameter in parameters} == {inspect.Parameter.KEYWORD_ONLY}

    tree = ast.parse(textwrap.dedent(inspect.getsource(sdk_client.request)))
    handlers: list[str | None] = []

    def visit(node: ast.AST, handler: ast.ExceptHandler | None) -> None:
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "_sleep_for_retry":
            assert handler is not None, f"line {node.lineno}: retry sleep outside an except block"
            assert not node.args, f"line {node.lineno}: positional retry sleep arguments"
            handlers.append(ast.unparse(handler.type) if handler.type is not None else None)
        for child in ast.iter_child_nodes(node):
            visit(child, node if isinstance(node, ast.ExceptHandler) else handler)

    visit(tree, None)
    assert "Exception" in handlers


def test_the_anthropic_sdk_asks_whether_to_retry_with_the_caught_error() -> None:
    """Chrys's Anthropic guard decides from the error the SDK hands ``_should_retry_exception``.

    So the hook must stay a plain method taking that one error, and
    ``request()`` must call it from the ``except`` block that caught the
    attempt's error, passing exactly that error, before any retry sleep.
    """
    import anthropic._base_client

    sdk_client = anthropic._base_client.AsyncAPIClient
    hook = sdk_client._should_retry_exception
    assert not inspect.iscoroutinefunction(hook)
    parameters = list(inspect.signature(hook).parameters.values())
    assert [parameter.kind for parameter in parameters] == [inspect.Parameter.POSITIONAL_OR_KEYWORD] * 2

    tree = ast.parse(textwrap.dedent(inspect.getsource(sdk_client.request)))
    decisions: list[str] = []
    for handler in ast.walk(tree):
        if not isinstance(handler, ast.ExceptHandler):
            continue
        calls = [
            node
            for node in ast.walk(handler)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "_should_retry_exception"
        ]
        for call in calls:
            assert [ast.unparse(arg) for arg in call.args] == [handler.name], (
                f"line {call.lineno}: not the caught error"
            )
            sleeps = [
                node.lineno
                for node in ast.walk(handler)
                if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "_sleep_for_retry"
            ]
            assert all(line > call.lineno for line in sleeps), f"line {call.lineno}: sleeps before deciding"
            decisions.append(ast.unparse(handler.type) if handler.type is not None else "")
    assert decisions == ["Exception"]


# ---------------------------------------------------------------------------
# Import cost
# ---------------------------------------------------------------------------


def _fresh_interpreter_output(code: str, tmp_path: Any) -> str:
    """Run *code* in a fresh interpreter and return what it printed."""
    home = str(tmp_path)
    env = {**os.environ, "HOME": home, "USERPROFILE": home, "APPDATA": home}
    result = subprocess.run(
        [sys.executable, "-c", code],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=ENGINE_TURN_TIMEOUT,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


_PRINT_PROVIDER_SDKS = "import sys\nprint(sorted(name for name in ('openai', 'anthropic') if name in sys.modules))\n"


def test_importing_the_llm_package_loads_no_provider_sdk(tmp_path: Any) -> None:
    code = "import chrys.service.llm\nimport chrys.service.llm.clients\n" + _PRINT_PROVIDER_SDKS
    assert _fresh_interpreter_output(code, tmp_path) == "[]"


@pytest.mark.parametrize("module", ["chrys.foundation.text.model_json", "chrys.kernel", "chrys.service.llm"])
def test_module_imports_in_a_fresh_interpreter(module: str, tmp_path: Any) -> None:
    """All three first imports also succeed on main."""
    _fresh_interpreter_output(f"import {module}", tmp_path)


class _SdkImports(Loader):
    """Record the thread resolving each SDK package, reusing the worker's real SDK objects."""

    packages = ("anthropic", "openai", "openai.resources", "openai.resources.responses")

    def __init__(self) -> None:
        self.cached = {name: sys.modules[name] for name in self.packages if name in sys.modules}
        self.on_main_thread: dict[str, bool] = {}

    def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> ModuleSpec | None:
        if fullname in self.packages:
            self.on_main_thread.setdefault(fullname, threading.current_thread() is threading.main_thread())
        if fullname in self.cached:
            return ModuleSpec(fullname, self, is_package=True)
        # A genuinely cold import goes through the normal loaders.
        return None

    def exec_module(self, module: ModuleType) -> None:
        # Preserve class identity for clients already imported by the test suite.
        sys.modules[module.__name__] = self.cached[module.__name__]


@pytest.mark.parametrize(
    ("provider", "expected"),
    [
        ("anthropic", {"anthropic"}),
        # Lazy resource imports left to the first request would stall the TUI there.
        ("openai", {"openai", "openai.resources", "openai.resources.responses"}),
    ],
)
async def test_building_a_client_imports_only_its_sdk_off_the_event_loop(provider: str, expected: set[str]) -> None:
    # Force cache misses for the observed packages. Re-executing thousands of SDK
    # modules in a new interpreter could exhaust the process deadline on busy CI.
    probe = _SdkImports()
    profile = ModelProfile(id="p", name="p", provider=provider, model_id="m", api_key="k")
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(sys, "meta_path", [probe, *sys.meta_path])
        for name in probe.cached:
            patch.delitem(sys.modules, name)
        client = await create_client(profile)
        await client.aclose()

    assert probe.on_main_thread == dict.fromkeys(expected, False)


@pytest.mark.parametrize("provider", ["anthropic", "openai"])
async def test_building_a_client_asks_the_os_off_the_event_loop(provider: str) -> None:
    sdk = await asyncio.to_thread(importlib.import_module, f"{provider}._base_client")
    profile = ModelProfile(id="p", name="p", provider=provider, model_id="m", api_key="k")
    on_main_thread: dict[str, bool] = {}
    real_uname = platform.uname

    def uname() -> platform.uname_result:
        on_main_thread.setdefault("uname", threading.current_thread() is threading.main_thread())
        return real_uname()

    def platform_name(*args: Any, **kwargs: Any) -> str:
        on_main_thread.setdefault("platform", threading.current_thread() is threading.main_thread())
        return "Probe-1.0"

    with pytest.MonkeyPatch.context() as patch:
        # Bypass the SDK's process-wide header cache for this build only.
        patch.setattr(sdk, "platform_headers", inspect.unwrap(sdk.platform_headers))
        patch.setattr(platform, "uname", uname)
        patch.setattr(platform, "platform", platform_name)
        client = await create_client(profile)
        await client.aclose()

    expected = {"uname": False, "platform": False} if provider == "openai" else {"uname": False}
    assert on_main_thread == expected


def test_every_combo_is_a_distinct_pair() -> None:
    pairs = {(CASES[f"{combo}_send"].provider, CASES[f"{combo}_send"].api_style) for combo in COMBOS}
    assert len(pairs) == len(COMBOS)
    assert ("openai", API_STYLE_RESPONSES) in pairs
