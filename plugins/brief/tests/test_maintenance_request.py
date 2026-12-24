# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The options a maintenance request carries on each kind of model profile."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import openai
import pytest
from plugins.brief.scripts.brief.adapters import model as model_module
from plugins.brief.scripts.brief.adapters.model import SelectedModel, maintenance_options

from chrys.kernel import Message
from chrys.service.llm.anthropic_messages.request import build_request
from chrys.service.profiles.models.schema import ModelProfile

_SCHEMA = {"title": "ClaimMaintenanceDelta", "type": "object"}


def _profile(provider="openai", base_url="https://api.openai.com/v1", **options):
    return ModelProfile(
        id="p1",
        name="p1",
        provider=provider,
        model_id="m1",
        base_url=base_url,
        api_key="unused",
        chat_options=json.dumps(options) if options else "",
    )


def _rejection(status=400, message="Unsupported value: 'temperature'", *, param=None):
    response = httpx.Response(status, request=httpx.Request("POST", "https://api.openai.com/v1/chat/completions"))
    error = openai.BadRequestError if status == 400 else openai.InternalServerError
    body = {"param": param, "message": message, "code": "unsupported_parameter"} if param else None
    return error(message, response=response, body=body)


class Endpoint:
    """Stands in for the host's one-shot request: records each request's options."""

    def __init__(self, *, refuses=lambda options: None, text='{"ok":true}'):
        self.requests = []
        self.refuses = refuses
        self.text = text

    async def create_client(self, profile):
        return object()

    async def get_final_response(self, client, messages, *, stream, options):
        self.requests.append(dict(options))
        if (error := self.refuses(options)) is not None:
            raise error
        return SimpleNamespace(text=self.text, finish_reason="stop", usage_details=None)


def _model(monkeypatch, profile, endpoint):
    monkeypatch.setattr(model_module, "create_client", endpoint.create_client)
    monkeypatch.setattr(model_module, "get_final_response", endpoint.get_final_response)
    return SelectedModel(profile)


async def _complete(model):
    return await model.complete(
        system_prompt="s", user_prompt="u", response_schema=_SCHEMA, max_output_tokens=4096, timeout_seconds=30
    )


def test_openai_compatible_profile_gets_json_mode_and_zero_temperature():
    options = maintenance_options(_profile(reasoning_effort="high", tools=[{"type": "x"}]), 4096)

    assert options == {
        "max_tokens": 4096,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "extra_body": {},
    }


def test_openrouter_and_deepseek_profiles_switch_reasoning_off():
    openrouter = maintenance_options(_profile(base_url="https://openrouter.ai/api/v1"), 4096)
    deepseek = maintenance_options(_profile(provider="deepseek-openai", base_url="https://api.deepseek.com"), 4096)

    assert openrouter["extra_body"] == {"reasoning": {"enabled": False}}
    assert deepseek["extra_body"] == {"thinking": {"type": "disabled"}}


def test_anthropic_profile_sends_no_schema_temperature_or_thinking():
    profile = _profile(
        provider="anthropic",
        base_url="https://api.anthropic.com",
        temperature=0.8,
        response_format={"type": "json_object"},
        thinking={"type": "enabled", "budget_tokens": 32000},
    )

    options = maintenance_options(profile, 4096)

    assert options == {"max_tokens": 4096}
    # Through the host's own builder: JSON mode would become output_config.format.schema={"type": "json_object"}.
    built = build_request(
        [Message("system", ["s"]), Message("user", ["u"])],
        options,
        {},
        model=profile.model_id,
        base_url=profile.base_url,
        default_headers={},
    ).request
    assert not {"output_config", "temperature", "thinking"} & built.keys()
    assert built["max_tokens"] == 4096


def test_anthropic_extra_body_cannot_reintroduce_maintenance_controls():
    profile = _profile(
        provider="anthropic",
        base_url="https://openrouter.ai/api/v1",
        extra_body={
            "temperature": 0.8,
            "response_format": {"type": "json_object"},
            "thinking": {"type": "enabled", "budget_tokens": 32000},
            "provider": {"allow_fallbacks": False},
        },
    )
    options = maintenance_options(profile, 4096)
    assert options == {"max_tokens": 4096, "extra_body": {"provider": {"allow_fallbacks": False}}}


@pytest.mark.parametrize(
    ("message", "param"),
    [
        ("Unsupported parameter: 'response_format'", None),
        ("This model does not support response_format", None),
        ("'temperature' does not support 0 with this model", None),
        ("JSON mode is not supported for this model", None),
        ("Only the default temperature is supported", None),
        ("This option is not supported", "response_format"),
    ],
)
async def test_refusal_identifies_an_option_forced_by_brief(monkeypatch, message, param):
    endpoint = Endpoint(
        refuses=lambda opts: _rejection(message=message, param=param) if "temperature" in opts else None
    )
    await _complete(_model(monkeypatch, _profile(), endpoint))
    assert len(endpoint.requests) == 2
    assert "response_format" not in endpoint.requests[1]


@pytest.mark.parametrize(
    ("message", "param"),
    [
        ("The request is invalid", None),
        ("Unsupported parameter: 'max_tokens'", None),
        ("Unsupported parameter: 'tools'. Supported options include temperature", None),
        ("Invalid value for max_tokens, temperature=0", None),
        ("Invalid messages for response_format json_object", "messages"),
        ("Messages must include the word JSON to use response_format", None),
    ],
)
async def test_unrelated_bad_request_never_retries_or_disables_json_mode(monkeypatch, message, param):
    endpoint = Endpoint(refuses=lambda _: _rejection(message=message, param=param))
    model = _model(monkeypatch, _profile(), endpoint)
    with pytest.raises(openai.BadRequestError):
        await _complete(model)
    assert len(endpoint.requests) == 1
    endpoint.refuses = lambda _: None
    await _complete(model)
    assert endpoint.requests[1]["response_format"] == {"type": "json_object"}


async def test_failed_fallback_is_not_remembered(monkeypatch):
    endpoint = Endpoint(refuses=lambda _: _rejection())
    model = _model(monkeypatch, _profile(), endpoint)
    with pytest.raises(openai.BadRequestError):
        await _complete(model)
    assert len(endpoint.requests) == 2
    endpoint.refuses = lambda _: None
    await _complete(model)
    assert endpoint.requests[2]["response_format"] == {"type": "json_object"}


async def test_no_retry_if_the_profile_has_the_same_rejected_temperature(monkeypatch):
    endpoint = Endpoint(refuses=lambda _: _rejection())
    model = _model(monkeypatch, _profile(temperature=0), endpoint)
    with pytest.raises(openai.BadRequestError):
        await _complete(model)
    assert len(endpoint.requests) == 1


async def test_refused_json_mode_is_asked_again_with_the_profile_options(monkeypatch):
    endpoint = Endpoint(refuses=lambda options: _rejection() if "temperature" in options else None)
    model = _model(monkeypatch, _profile(), endpoint)

    reply = await _complete(model)

    assert reply.text == '{"ok":true}'
    assert [sorted(request) for request in endpoint.requests] == [
        ["extra_body", "max_tokens", "response_format", "temperature"],
        ["extra_body", "max_tokens"],
    ]
    # The endpoint's answer is remembered: the next call does not pay for the refusal again.
    await _complete(model)
    assert len(endpoint.requests) == 3
    assert "temperature" not in endpoint.requests[2]


async def test_server_error_is_not_asked_again(monkeypatch):
    endpoint = Endpoint(refuses=lambda options: _rejection(500))
    model = _model(monkeypatch, _profile(), endpoint)

    with pytest.raises(openai.InternalServerError):
        await _complete(model)

    assert len(endpoint.requests) == 1


async def test_refusal_on_anthropic_has_no_second_request(monkeypatch):
    endpoint = Endpoint(refuses=lambda options: _rejection())
    model = _model(monkeypatch, _profile(provider="anthropic", base_url="https://api.anthropic.com"), endpoint)

    with pytest.raises(openai.BadRequestError):
        await _complete(model)

    assert len(endpoint.requests) == 1


async def test_fenced_reply_without_json_mode_is_unwrapped(monkeypatch):
    endpoint = Endpoint(text='```json\n{"ok":true}\n```')
    model = _model(monkeypatch, _profile(provider="anthropic", base_url="https://api.anthropic.com"), endpoint)

    assert (await _complete(model)).text == '{"ok":true}'


async def test_reply_under_json_mode_is_passed_through(monkeypatch):
    endpoint = Endpoint(text='```json\n{"ok":true}\n```')
    model = _model(monkeypatch, _profile(), endpoint)

    assert (await _complete(model)).text == '```json\n{"ok":true}\n```'


async def test_truncation_stops_when_the_effective_limit_is_reached(monkeypatch):
    from plugins.brief.scripts.brief.implementation.model_calls.policy import (
        CallSettings,
        ModelCallError,
        structured_call,
    )

    class Truncated(Endpoint):
        async def get_final_response(self, *args, **kwargs):
            response = await super().get_final_response(*args, **kwargs)
            response.finish_reason = "length"
            return response

    endpoint = Truncated()
    profile = _profile()
    profile.max_output_tokens = 8192
    model = _model(monkeypatch, profile, endpoint)
    with pytest.raises(ModelCallError, match="truncated"):
        await structured_call(
            model,
            system_prompt="s",
            user_prompt="u",
            response_schema=_SCHEMA,
            parse=lambda reply: reply,
            settings=CallSettings(),
        )
    assert [row["max_tokens"] for row in endpoint.requests] == [8192]


@pytest.mark.parametrize("key", ["max_tokens", "max_completion_tokens", "max_output_tokens"])
def test_effective_profile_limit_cannot_be_overridden_by_retries(key):
    profile = _profile(**{key: 2048}, extra_body={"max_tokens": 65536})
    for budget in (16384, 32768):
        options = maintenance_options(profile, budget)
        assert options["max_tokens"] == 2048
        assert "max_tokens" not in options["extra_body"]
