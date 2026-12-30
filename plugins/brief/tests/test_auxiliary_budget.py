# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Admission, usage attribution and isolation of the standalone Brief model."""

# ruff: noqa: S101 - test assertions.

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
import test_host_flow as flow
from plugins.brief.scripts.brief.adapters import model as model_module
from plugins.brief.scripts.brief.adapters.model import maintenance_options
from plugins.brief.scripts.brief.implementation.model_calls.policy import ModelCallError
from test_host_flow import _REQUEST, Host, loaded_entry
from test_maintenance_request import Endpoint, _complete, _model, _profile, _rejection

from chrys.foundation.errors import ProviderResponseError
from chrys.foundation.models.invocations import InvocationOrigin, current_invocation_origin
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.service.profiles.models.schema import UNCONFIGURED_MODEL_ID

home, endpoint, live_model = flow.home, flow.endpoint, flow.live_model


@pytest.mark.parametrize("fixed", [False, True])
async def test_search_spending_reaches_host_and_excess_queries_stay_local(
    home, endpoint, live_model, monkeypatch, fixed
):
    host = Host(home, loaded_entry.extension)
    host.scope.models = live_model
    if fixed:
        (host.bound.runtime.context.data_dir / "maintenance-profile.txt").write_text("saved", encoding="utf-8")
    usage = []
    live_model.report = usage.append

    async def call(*args, **kwargs):
        result = await endpoint.get_final_response(*args, **kwargs)
        result.usage_details = {"input_token_count": 20, "output_token_count": 10}
        return result

    monkeypatch.setattr(model_module, "get_final_response", call)
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        for i in range(9):
            result = await host.runtime.inspect([f"sum of arguments {i}?"])
        assert len(usage) == len(endpoint.calls) == 9
        assert sum(item["total_token_count"] for item in usage) == 270
        assert all(item["extension_id"] == "icode/brief" for item in usage)
        assert "matched by keyword" in result
        assert "R1" in result
        assert endpoint.profiles == ["saved" if fixed else "live"]
        with current_invocation_origin.set(replace(host.origin, invocation_id="next-turn")):
            await host.runtime.inspect(["sum of arguments?"])
        assert len(usage) == len(endpoint.calls) == 10


async def test_parallel_calls_share_reservations_and_slots(monkeypatch):
    entered = 0
    active = 0
    high_water = 0

    async def respond(client, messages, *, stream, options):
        nonlocal entered, active, high_water
        entered += 1
        active += 1
        high_water = max(active, high_water)
        await asyncio.sleep(0)
        active -= 1
        return SimpleNamespace(text="{}", finish_reason="stop", usage_details=None)

    model = _model(monkeypatch, _profile(), Endpoint())
    monkeypatch.setattr(model_module, "get_final_response", respond)
    with current_invocation_origin.set(InvocationOrigin("turn", "s", "one", None)):
        results = await asyncio.gather(*(_complete(model) for _ in range(36)), return_exceptions=True)
    assert entered == 32 and high_water == 2
    assert sum(isinstance(r, ModelCallError) and r.code == "budget_exhausted" for r in results) == 4


async def test_tokens_and_fallback_attempts_are_bounded(monkeypatch):
    profile = replace(_profile(), max_context_tokens=130000, max_output_tokens=40000)
    stub = Endpoint(refuses=lambda opts: _rejection() if "temperature" in opts else None)
    model = _model(monkeypatch, profile, stub)
    model.configure_budget(10, 81_920)
    with pytest.raises(ModelCallError, match="budget_exhausted"):
        await model.complete(
            system_prompt="s",
            user_prompt="u",
            response_schema={"title": "long"},
            max_output_tokens=33000,
            timeout_seconds=30,
        )
    assert len(stub.requests) == 1


async def test_unused_output_space_is_released_after_an_unmetered_completion(monkeypatch):
    profile = replace(_profile(), max_context_tokens=130000, max_output_tokens=40000)
    stub = Endpoint()
    model = _model(monkeypatch, profile, stub)
    usage = []
    model.report_usage = usage.append
    model.configure_budget(10, 81_920)
    for _ in range(2):
        await model.complete(
            system_prompt="s",
            user_prompt="u",
            response_schema={"title": "long"},
            max_output_tokens=33000,
            timeout_seconds=30,
        )
    assert not usage
    assert len(stub.requests) == 2


async def test_failed_provider_response_is_accounted_once(monkeypatch):
    usage = []
    failure = ProviderResponseError("failed", "failed", retryable=False, usage_details={"total_token_count": 12})
    model = _model(monkeypatch, _profile(), Endpoint(refuses=lambda options: failure))
    model.report_usage = usage.append
    with pytest.raises(ProviderResponseError):
        await _complete(model)
    assert usage == [{"total_token_count": 12}]


async def test_usage_accounted_once_even_when_truncated(monkeypatch):
    usage = []
    model = _model(monkeypatch, _profile(), Endpoint())
    model.report_usage = usage.append

    async def respond(*args, **kwargs):
        return SimpleNamespace(text="{", finish_reason="length", usage_details={"total_token_count": 12})

    monkeypatch.setattr(model_module, "get_final_response", respond)
    with pytest.raises(ModelCallError, match="truncated"):
        await _complete(model)
    assert usage == [{"total_token_count": 12}]


async def test_context_counts_system_schema_and_user_before_dispatch(monkeypatch):
    profile = replace(_profile(), max_context_tokens=8192, max_output_tokens=4096)
    costs = []
    model = _model(monkeypatch, profile, Endpoint())

    async def respond(client, messages, *, stream, options):
        inputs = sum(6 + MixedLanguageTokenizer().count_tokens(m.text) for m in messages)
        costs.append(inputs + options["max_tokens"])
        return SimpleNamespace(text="{}", finish_reason="stop", usage_details=None)

    monkeypatch.setattr(model_module, "get_final_response", respond)
    args = {"system_prompt": "s" * 4000, "user_prompt": "u" * 16000, "max_output_tokens": 4096, "timeout_seconds": 20}
    await model.complete(**args, response_schema={"title": "test"})
    with pytest.raises(ModelCallError, match="context_window_exceeded"):
        await model.complete(**args, response_schema={"description": "x" * 16000})
    assert len(costs) == 1 and costs[0] <= 8192


@pytest.mark.parametrize("json_mode", [False, True])
def test_profile_options_cannot_override_request_or_retain_conversation(json_mode):
    data = {
        "store": True,
        "previous_response_id": "other",
        "tools": [{}],
        "instructions": "other",
        "messages": [],
        "conversation": "other",
        "max_tokens": 2000,
        "model": "alias",
    }
    options = maintenance_options(
        _profile(**data, extra_body={**data, "provider": {"allow_fallbacks": False}}), 8000, json_mode=json_mode
    )
    assert options["max_tokens"] == 2000
    assert options["store"] is False
    assert options["model"] == "alias"
    assert not {"tools", "instructions", "messages", "conversation", "previous_response_id"} & options.keys()
    assert options["extra_body"] == {"model": "alias", "provider": {"allow_fallbacks": False}}


@pytest.mark.parametrize("before,after,paused", [("live.invalid", "Live.invalid", False), ("/v1", "/V1", True)])
async def test_active_endpoint_normalizes_only_authority(home, endpoint, live_model, before, after, paused):
    host = Host(home, loaded_entry.extension)
    host.scope.models = live_model
    path = home / "config/models/live.yaml"
    path.write_text(path.read_text(encoding="utf-8").replace(before, after), encoding="utf-8")
    async with host:
        assert bool(host.runtime.model.maintenance_notice) == paused


async def test_pinned_placeholder_never_sends(home, endpoint):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    path = home / "config/models/brief-test.yaml"
    path.write_text(
        path.read_text(encoding="utf-8").replace("model_id: m1", f"model_id: {UNCONFIGURED_MODEL_ID}"), encoding="utf-8"
    )
    async with host:
        assert host.runtime.model.maintenance_notice
        await host.user_input(_REQUEST)
        await host.shell("pytest test_total.py", "1 passed")
        assert host.queued() == 1
        assert not endpoint.profiles


async def test_long_turn_can_review_after_updates(home, endpoint, monkeypatch):
    async def metered(*args, **kwargs):
        response = await endpoint.get_final_response(*args, **kwargs)
        response.usage_details = {"input_token_count": 15162, "output_token_count": 600}
        return response

    monkeypatch.setattr(model_module, "get_final_response", metered)
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        for i in range(23):
            await host.tool_result("edit_file", "filesystem.write", {"path": f"a{i}.py"}, "ok")
            await host.shell(f"pytest -q test_{i}.py", "1 passed")
            await host.runtime.update_brief()
        await host.tool_result("edit_file", "filesystem.write", {"path": "total.py"}, "ok")
        result = json.loads(await host.runtime.review_brief())
        assert result["outcome"] == "review_ready" and not result["maintenance_error"]
        assert len(endpoint.calls) >= 25
        assert endpoint.calls[-1] == "BriefRequirementAssessment"


async def test_explicit_review_owns_the_reserved_budget(home, endpoint):
    (home / "config").mkdir(exist_ok=True)
    (home / "config/brief.json").write_text('{"turn_budget_calls": 20}', encoding="utf-8")
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        model = host.runtime.model
        for _ in range(15):
            await _complete(model)
        with pytest.raises(ModelCallError, match="budget_exhausted"):
            await _complete(model)
        await host.tool_result("edit_file", "filesystem.write", {"path": "total.py"}, "ok")
        result = json.loads(await host.runtime.review_brief())
        assert result["outcome"] == "review_ready" and not result["maintenance_error"]
        assert "BriefRequirementAssessment" in endpoint.calls
        with pytest.raises(ModelCallError, match="budget_exhausted"):
            await _complete(model)


def test_ordinary_work_cannot_spend_last_fifth_or_exceed_total():
    budget = model_module._ProfileBudget("t", max_calls=10, max_tokens=100_000)
    budget.reserve(80_000)
    with pytest.raises(ModelCallError, match="budget_exhausted"):
        budget.reserve(1)
    budget.reserve(20_000, review=True)
    with pytest.raises(ModelCallError, match="budget_exhausted"):
        budget.reserve(1, review=True)
    assert budget.tokens == 100_000 and budget.calls == 2


@pytest.mark.parametrize(("key", "value"), [("turn_budget_calls", True), ("turn_budget_tokens", 0)])
def test_invalid_turn_budget_rejected(tmp_path, key, value):
    from plugins.brief.scripts.brief.adapters.session.config import load_brief_options

    (tmp_path / "brief.json").write_text(json.dumps({key: value}), encoding="utf-8")
    with pytest.raises(ValueError, match=key):
        load_brief_options(tmp_path)


async def test_budget_error_does_not_schedule_same_turn_retry(home, endpoint):
    (home / "config").mkdir(exist_ok=True)
    (home / "config/brief.json").write_text('{"turn_budget_calls": 5}', encoding="utf-8")
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        for _ in range(3):
            await _complete(host.runtime.model)
        await host.tool_result("edit_file", "filesystem.write", {"path": "total.py"}, "ok")
        result = json.loads(await host.runtime.review_brief())
        assert result["outcome"] == "review_incomplete"
        assert result["assessment_error"] == "budget_exhausted"
        assert "next_action" not in result and "next turn" in result["next_check"]
        assert len(endpoint.calls) == 5


@pytest.mark.parametrize("tokens", [8192, 65535])
def test_reject_turn_budget_too_small_for_maintenance(tmp_path, tokens):
    from plugins.brief.scripts.brief.adapters.session.config import load_brief_options

    (tmp_path / "brief.json").write_text(json.dumps({"turn_budget_tokens": tokens}), encoding="utf-8")
    with pytest.raises(ValueError, match="turn_budget_tokens must be an integer >= 65536"):
        load_brief_options(tmp_path)


async def test_minimum_turn_budget_can_complete_short_review(home, endpoint):
    (home / "config").mkdir(exist_ok=True)
    (home / "config/brief.json").write_text('{"turn_budget_tokens":65536,"turn_budget_calls":5}', encoding="utf-8")
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.tool_result("edit_file", "filesystem.write", {"path": "total.py"}, "ok")
        result = json.loads(await host.runtime.review_brief())
        assert result["outcome"] == "review_ready"
        assert not result["maintenance_error"] and not result["assessment_error"]
        assert "BriefRequirementAssessment" in endpoint.calls
