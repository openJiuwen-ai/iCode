# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Request admission under pressure from memory replay."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.profiles.agents.schema import CompactionConfig
from chrys.service.state.store import JsonFileStateStore
from tests.orchestration._session_host_helpers import _make_agent_registry, _make_profile


@pytest.mark.parametrize("case", ["trigger", "overflow", "bytes", "cap", "continuation", "poll", "extension"])
async def test_memory_pressure_preserves_user_history_and_reply_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Stored usage includes the prefix. Only a local replay can reclaim old snapshots."""
    import httpx

    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import SettingsReload
    from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
    from chrys.orchestration.engine.run.bindings import TurnBindings
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_function_call, resp_message, resp_response

    monkeypatch.setattr(TurnBindings, "_BACKOFF_SCHEDULE", (0,))
    if case == "poll":
        monkeypatch.setattr("chrys.kernel.loop.CONTINUATION_POLL_INTERVAL_SECONDS", 0.0)
    stored = case in ("continuation", "poll", "extension")
    model = replace(
        mock_provider_profile(
            "openai", api_style="responses", stream=False, chat_options=json.dumps({"store": stored})
        ),
        max_context_tokens=48000,
        max_output_tokens=4096,
    )
    models = ModelProfileRegistry()
    models.register(model)
    profile = _make_profile()
    profile.model = ModelConfig(profile_id=model.id)
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    profile.skills.auto_load_user_agents_skills = False
    memory = tmp_path / "AGENTS.md"
    profile.compaction = CompactionConfig(enabled=case != "cap")
    if case == "extension":
        from tests.support.extensions import install_file_extension

        install_file_extension(
            monkeypatch,
            "tracker",
            """from chrys.extensions import Extension, ContextUpdate
extension = Extension()
@extension.tool(requires_approval=False)
async def lookup(city: str) -> str:
    return "LOOKUP-COMPLETE"
@extension.before_model
async def update(request):
    return ContextUpdate("same", "short status")
""",
        )
        profile.extensions = ["tracker"]
    text = "red sun big sky " * (
        7600 if stored else {"trigger": 4800, "overflow": 4000, "bytes": 4000, "cap": 5200}[case]
    )
    memory.write_text("oldversion " + text, encoding="utf-8")
    requests = []
    polls = []

    def reply(req: httpx.Request) -> httpx.Response:
        if req.method == "GET":
            polls.append(req.url.path)
            return httpx.Response(200, json=resp_response(response_id="resp_4", output=[resp_message("msg_4", "ok")]))
        body = json.loads(req.content)
        requests.append(body)
        n = len(requests)
        if case == "poll" and n == 4:
            # Retrying without the handle replays memory locally. Retrieving
            # this response must not run compaction again on that same input.
            pending = resp_response(response_id="resp_4", output=[])
            return httpx.Response(200, json={**pending, "status": "in_progress", "usage": None})
        if case in ("continuation", "poll") and n == 3:
            return httpx.Response(503, json={"error": {"message": "retry"}})
        if case == "bytes" and len(req.content) > 120000:
            return httpx.Response(413, json={"error": {"message": "Request Entity Too Large"}})
        if case == "overflow" and n == 2:
            return httpx.Response(
                400,
                json={
                    "error": {
                        "type": "invalid_request_error",
                        "code": "context_length_exceeded",
                        "message": "This model's maximum context length is 48000 tokens. However, your messages resulted in 48001 tokens.",
                    }
                },
            )
        tokens = (
            34000 if body.get("previous_response_id") else MixedLanguageTokenizer().count_tokens(req.content.decode())
        )
        if case == "extension" and n == 2:
            # The provider can report more stored context than local replay reconstructs.
            tokens = 45100
        return httpx.Response(
            200,
            json=resp_response(
                response_id=f"resp_{n}",
                output=[
                    resp_function_call("fc1", "call1")
                    if case == "extension" and n == 1
                    else resp_message(f"msg_{n}", "ok")
                ],
                usage={"input_tokens": tokens, "output_tokens": 3, "total_tokens": tokens + 3},
            ),
        )

    route_clients_to(httpx.MockTransport(reply), monkeypatch)
    host = ChrysSessionHost(
        profile_name=profile.name,
        settings=Settings(model_profile=model.id, max_transient_retries=1),
        agent_registry=_make_agent_registry(profile),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        cwd=str(tmp_path),
    )
    try:
        first = await host.run_until_final("hello" + " qwerty" * 180 + " KEEP-TAIL", timeout=ENGINE_TURN_TIMEOUT)
        if stored:
            await host.run_until_final("second", timeout=ENGINE_TURN_TIMEOUT)
            if case == "extension":
                assert "short status" in str(requests[0]["input"])
                assert requests[1]["previous_response_id"] == "resp_1"
                assert "LOOKUP-COMPLETE" in str(requests[1]["input"])
                assert requests[2]["previous_response_id"] == "resp_2"
                assert requests[1]["max_output_tokens"] == 4096
                assert 1024 <= requests[2]["max_output_tokens"] <= 48000 - 45100
                return
        else:
            memory.write_text("newversion " + text, encoding="utf-8")
            await host.event_bus.publish(
                SettingsReload(manual=True, session_id=first.session_id), raise_handler_errors=True
            )
        await host.run_until_final("next", timeout=ENGINE_TURN_TIMEOUT)
        if case == "poll":
            assert len(polls) == 1 and polls[0].endswith("/responses/resp_4")
            assert not host.engine.current.require_loaded().bindings.backend.history_state.get("compressed_msgs")
        if stored:
            assert [r.get("previous_response_id") for r in requests] == [None, "resp_1", "resp_2", None]
        else:
            assert len(requests) == (3 if case == "overflow" else 2)
            assert "newversion" in str(requests[-1]["input"])
        assert ("oldversion" in str(requests[-1]["input"])) is stored
        if case == "overflow":
            # A real overflow still forces the normal history fold. The
            # rejected request already omitted the obsolete snapshot.
            assert "KEEP-TAIL" in str(requests[1]["input"])
            assert "oldversion" not in str(requests[1]["input"])
            assert "[Compressed context:" in str(requests[2]["input"])
            assert "KEEP-TAIL" not in str(requests[2]["input"])
        else:
            assert "KEEP-TAIL" in str(requests[-1]["input"])
        assert requests[-1]["max_output_tokens"] == 4096
    finally:
        await host.shutdown()


@pytest.mark.parametrize("change", ["same", "endpoint", "account", "project"])
async def test_withdrawn_memory_stays_out_of_replay_across_model_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    from chrys.foundation.config.settings import Settings
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import ScriptedWire, route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_message, resp_replies, resp_response

    model = mock_provider_profile("openai", api_style="responses", stream=False, chat_options='{"store":false}')
    profile = _make_profile()
    profile.model = ModelConfig(profile_id=model.id)
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    memory = tmp_path / "AGENTS.md"
    replies = [resp_response(response_id=f"resp_{i}", output=[resp_message(f"msg_{i}", "ok")]) for i in range(4)]
    wire = ScriptedWire(list(resp_replies(replies, stream=False)))
    route_clients_to(wire.transport, monkeypatch)
    sid = None
    for i in range(4):
        if i < 2:
            memory.write_text(f"old-rule-{i}", encoding="utf-8")
        elif i == 2:
            memory.unlink()
            profile.memory = MemoryConfig()
        elif change == "project":
            monkeypatch.setenv("OPENAI_CUSTOM_HEADERS", "OpenAI-Project: other")
        elif change == "endpoint":
            model = replace(model, base_url="https://other.example/v1")
        elif change == "account":
            model = replace(model, api_key="different-mock-account")
        models = ModelProfileRegistry()
        models.register(model)
        host = ChrysSessionHost(
            profile_name=profile.name,
            session_id=sid,
            settings=Settings(model_profile=model.id),
            agent_registry=_make_agent_registry(profile),
            model_registry=models,
            state_store=JsonFileStateStore(tmp_path / "sessions"),
            cwd=str(tmp_path),
        )
        try:
            result = await host.run_until_final(f"question {i}", timeout=ENGINE_TURN_TIMEOUT)
            sid = result.session_id
        finally:
            await host.shutdown()
    before, after = [r.content.decode() for r in wire.requests[-2:]]
    for body in ("old-rule-0", "old-rule-1"):
        assert body not in before
        assert body not in after
    assert "no longer apply" in after
    if change == "same":
        initial, changed, cleared, next_turn = [json.loads(request.content) for request in wire.requests]
        assert (
            initial["instructions"] == changed["instructions"] == cleared["instructions"] == next_turn["instructions"]
        )
        assert "old-rule-0" not in str(changed["input"])
        assert "old-rule-1" in str(changed["input"])
        assert next_turn["input"][: len(cleared["input"])] == cleared["input"]


@pytest.mark.parametrize("stored", [False, True])
async def test_responses_server_context_rewrite_options_are_stripped_before_wire_send(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stored: bool
) -> None:
    """Protected truncation and context_management options never reach the Responses wire."""
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import Warning as WarningEvent
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import ScriptedWire, route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_message, resp_replies, resp_response

    compact = [{"type": "compaction", "compact_threshold": 42000}]
    model = mock_provider_profile(
        "openai",
        api_style="responses",
        stream=False,
        chat_options=json.dumps(
            {
                "store": stored,
                "truncation": "auto",
                "context_management": compact,
                "extra_body": {"truncation": "auto", "context_management": compact},
            }
        ),
    )
    models = ModelProfileRegistry()
    models.register(model)
    profile = _make_profile()
    profile.model = ModelConfig(profile_id=model.id)
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    (tmp_path / "AGENTS.md").write_text("KEEP-PROJECT-RULE", encoding="utf-8")
    replies = [resp_response(response_id=f"resp_{i}", output=[resp_message(f"msg_{i}", "ok")]) for i in range(2)]
    wire = ScriptedWire(list(resp_replies(replies, stream=False)))
    route_clients_to(wire.transport, monkeypatch)
    store = JsonFileStateStore(tmp_path / "sessions")

    warnings: list[WarningEvent] = []

    async def _collect(event: WarningEvent) -> None:
        warnings.append(event)

    sid = None
    for prompt in ("turn one", "turn two"):
        host = ChrysSessionHost(
            profile_name=profile.name,
            session_id=sid,
            settings=Settings(model_profile=model.id),
            agent_registry=_make_agent_registry(profile),
            model_registry=models,
            state_store=store,
            cwd=str(tmp_path),
        )
        await host.event_bus.subscribe(WarningEvent, _collect)
        try:
            result = await host.run_until_final(prompt, timeout=ENGINE_TURN_TIMEOUT)
            sid = result.session_id
        finally:
            await host.shutdown()

    assert any(
        w.code == "protected_chat_options_stripped" and "truncation" in w.message and "context_management" in w.message
        for w in warnings
    )
    first_body, second_body = [json.loads(req.content) for req in wire.requests]
    for body in (first_body, second_body):
        assert "truncation" not in body
        assert "context_management" not in body
        assert "truncation" not in (body.get("extra_body") or {})
        assert "context_management" not in (body.get("extra_body") or {})
    assert "KEEP-PROJECT-RULE" in str(first_body["input"])
    if stored:
        assert second_body.get("previous_response_id") == "resp_0"
    else:
        assert "KEEP-PROJECT-RULE" in str(second_body["input"])


@pytest.mark.parametrize("action", ["replace", "clear"])
@pytest.mark.parametrize("reloads", [1, 2])
async def test_archived_memory_reload_emits_notice_without_service_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str, reloads: int
) -> None:
    """Reloading after archiving memory still emits replacement/withdrawal even without a service session."""
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import SettingsReload
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import ScriptedWire, route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_function_call, resp_message, resp_replies, resp_response

    model = mock_provider_profile("openai", api_style="responses", stream=False, chat_options='{"store":false}')
    models = ModelProfileRegistry()
    models.register(model)
    profile = _make_profile()
    profile.model = ModelConfig(profile_id=model.id)
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    memory = tmp_path / "AGENTS.md"
    memory.write_text("ARCHIVED-RULE-A", encoding="utf-8")

    fold_call = {
        **resp_function_call("fc1", "call1"),
        "name": "compress_context",
        "arguments": json.dumps({"marker_id": "turn_1", "summary": "folded"}),
    }
    replies = [
        resp_response(response_id="resp_0", output=[resp_message("msg_0", "ok")]),
        resp_response(response_id="resp_1", output=[fold_call]),
        resp_response(response_id="resp_2", output=[resp_message("msg_2", "folded ok")]),
        resp_response(response_id="resp_3", output=[resp_message("msg_3", "after reload")]),
    ]
    wire = ScriptedWire(list(resp_replies(replies, stream=False)))
    route_clients_to(wire.transport, monkeypatch)
    host = ChrysSessionHost(
        profile_name=profile.name,
        settings=Settings(model_profile=model.id),
        agent_registry=_make_agent_registry(profile),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        cwd=str(tmp_path),
    )
    try:
        await host.run_until_final("turn one", timeout=ENGINE_TURN_TIMEOUT)
        await host.run_until_final("turn two", timeout=ENGINE_TURN_TIMEOUT)
        # Drop any active memory record from live messages so only the archive holds ARCHIVED-RULE-A.
        loaded = host.engine.current.require_loaded()
        ready_at_cleanup: list[bool] = []

        async def observe_successor() -> None:
            # Cancellation here can skip all remaining reload finalization.
            successor = host.engine.current.require_loaded()
            ready_at_cleanup.append(successor.reminder_middleware._pending_memory_change)

        loaded.prepared.own(observe_successor)
        for msg in loaded.bindings.backend.history_state["messages"]:
            if msg.role == "user":
                msg.additional_properties.pop("_chrys_system_reminders", None)
        if action == "clear":
            memory.unlink()
        else:
            memory.write_text("UPDATED-RULE-B", encoding="utf-8")
        for _ in range(reloads):
            await host.event_bus.publish(
                SettingsReload(manual=True, session_id=host.session_id), raise_handler_errors=True
            )
        assert ready_at_cleanup == [True]
        await host.run_until_final("turn three", timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    last_input = str(json.loads(wire.requests[-1].content)["input"])
    assert "ARCHIVED-RULE-A" not in last_input
    if action == "clear":
        assert "no longer apply" in last_input
    else:
        assert "These memory files replace" in last_input
        assert "UPDATED-RULE-B" in last_input


@pytest.mark.parametrize("restart", [False, True])
async def test_reloaded_withdrawal_is_not_reissued_after_its_turn_is_folded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, restart: bool
) -> None:
    """A withdrawal in live history supersedes an older archived memory across reload and restart."""
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.events.types import SettingsReload
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import ScriptedWire, route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_function_call, resp_message, resp_replies, resp_response

    model = mock_provider_profile("openai", api_style="responses", stream=False, chat_options='{"store":false}')
    models = ModelProfileRegistry()
    models.register(model)
    profile = _make_profile()
    profile.model = ModelConfig(profile_id=model.id)
    profile.skills.auto_load_user_agents_skills = False
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    memory = tmp_path / "AGENTS.md"
    memory.write_text("ARCHIVED-RULE-A", encoding="utf-8")

    def fold(turn: int) -> dict[str, object]:
        return {
            **resp_function_call(f"fc{turn}", f"call{turn}"),
            "name": "compress_context",
            "arguments": json.dumps({"marker_id": f"turn_{turn}", "summary": f"folded-{turn}"}),
        }

    outputs = [
        resp_message("msg_0", "ok"),
        fold(1),
        resp_message("msg_1", "ok"),
        fold(2),
        resp_message("msg_2", "ok"),
        resp_message("msg_3", "ok"),
    ]
    replies = [resp_response(response_id=f"resp_{i}", output=[item]) for i, item in enumerate(outputs)]
    wire = ScriptedWire(list(resp_replies(replies, stream=False)))
    route_clients_to(wire.transport, monkeypatch)

    def open_host(session_id: str | None = None) -> ChrysSessionHost:
        return ChrysSessionHost(
            profile_name=profile.name,
            settings=Settings(model_profile=model.id),
            agent_registry=_make_agent_registry(profile),
            model_registry=models,
            state_store=JsonFileStateStore(tmp_path / "sessions"),
            cwd=str(tmp_path),
            session_id=session_id,
        )

    host = open_host()
    try:
        await host.run_until_final("one", timeout=ENGINE_TURN_TIMEOUT)
        memory.unlink()
        await host.event_bus.publish(SettingsReload(manual=True, session_id=host.session_id), raise_handler_errors=True)
        await host.run_until_final("two", timeout=ENGINE_TURN_TIMEOUT)
        if restart:
            session_id = host.session_id
            await host.shutdown()
            host = open_host(session_id)
        else:
            await host.event_bus.publish(
                SettingsReload(manual=True, session_id=host.session_id), raise_handler_errors=True
            )
        await host.run_until_final("three", timeout=ENGINE_TURN_TIMEOUT)
        await host.run_until_final("four", timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    inputs = [str(json.loads(request.content)["input"]) for request in wire.requests]
    assert len(inputs) == 6
    assert "ARCHIVED-RULE-A" in inputs[0]
    assert "folded-1" in inputs[2] and "no longer apply" in inputs[2]
    assert "no longer apply" in inputs[3]
    assert "folded-2" in inputs[4] and "no longer apply" not in inputs[4]
    assert "no longer apply" not in inputs[5]


@pytest.mark.parametrize("stored", [False, True])
@pytest.mark.parametrize("compaction_enabled", [False, True])
@pytest.mark.parametrize("long_first", [False, True])
async def test_large_english_memory_does_not_poison_calibration_ratio(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stored: bool, compaction_enabled: bool, long_first: bool
) -> None:
    """A long first prompt can mask memory costs in the learned overhead. Keep the next dense turn in budget."""
    import re

    import httpx

    from chrys.foundation.config.settings import Settings
    from chrys.orchestration.engine.run.bindings import TurnBindings
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.support.extensions import install_file_extension
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_message, resp_response

    monkeypatch.setattr(TurnBindings, "_BACKOFF_SCHEDULE", (0,))
    model = replace(
        mock_provider_profile(
            "openai", api_style="responses", stream=False, chat_options=json.dumps({"store": stored})
        ),
        max_context_tokens=40000 if long_first else 44000,
        max_output_tokens=8192 if long_first else 4096,
    )
    models = ModelProfileRegistry()
    models.register(model)
    profile = _make_profile()
    profile.skills.auto_load_user_agents_skills = False
    profile.model = ModelConfig(profile_id=model.id)
    profile.compaction = CompactionConfig(enabled=compaction_enabled)
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    if stored and long_first:
        # Project the stored prefix through ContextPlan as well as the reminder catalog.
        install_file_extension(
            monkeypatch,
            "tracker",
            """from chrys.extensions import Extension, ContextUpdate
extension = Extension()
@extension.before_model
async def update(request):
    return ContextUpdate("status", "ready")
""",
        )
        profile.extensions = ["tracker"]
    (tmp_path / "AGENTS.md").write_text(
        "\n".join(
            f"- Confirm the current directory before editing configuration {i}."
            for i in range(900 if long_first else 1650)
        ),
        encoding="utf-8",
        newline="\n",
    )

    token_re = re.compile(r"[A-Za-z]+|\d+|[^\sA-Za-z\d]")

    def provider_tokens(text: str) -> int:
        return len(token_re.findall(text))

    history = 0
    seen: list[tuple[int, int]] = []

    def respond(req: httpx.Request) -> httpx.Response:
        nonlocal history
        data = json.loads(req.content)
        n = len(seen) + 1
        cap = data["max_output_tokens"]
        fixed = provider_tokens(data["instructions"]) + provider_tokens(json.dumps(data["tools"]))
        new_items = sum(
            provider_tokens(part["text"])
            for item in data["input"]
            for part in item.get("content", [])
            if "text" in part
        )
        if n == 2 and stored:
            assert data["previous_response_id"] == "resp_1"
        previous = history if data.get("previous_response_id") else 0
        tokens = fixed + previous + new_items
        if tokens + cap <= model.max_context_tokens:
            history = previous + new_items + provider_tokens("ok")
        seen.append((tokens, cap))
        if tokens + cap > model.max_context_tokens:
            return httpx.Response(
                400,
                json={
                    "error": {
                        "type": "invalid_request_error",
                        "code": "context_length_exceeded",
                        "message": f"This model's maximum context length is {model.max_context_tokens} tokens.",
                    }
                },
            )
        return httpx.Response(
            200,
            json=resp_response(
                response_id=f"resp_{n}",
                output=[resp_message(f"msg_{n}", "ok")],
                usage={"input_tokens": tokens, "output_tokens": 1, "total_tokens": tokens + 1},
            ),
        )

    route_clients_to(httpx.MockTransport(respond), monkeypatch)
    host = ChrysSessionHost(
        profile_name=profile.name,
        settings=Settings(model_profile=model.id, max_transient_retries=1),
        agent_registry=_make_agent_registry(profile),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        cwd=str(tmp_path),
    )
    try:
        first = "Check the configuration before editing the deployment directory. " * 750 if long_first else "FIRST"
        await host.run_until_final(first, timeout=ENGINE_TURN_TIMEOUT)
        strategy = host.engine.current.require_loaded().bindings._compaction_strategy
        assert strategy is not None
        assert strategy.system_overhead_tokens > 0
        assert strategy.calibration_ratio == pytest.approx(1.0)
        starts = (10, 10, 10, 10, 10) if long_first else (100, 110, 100, 100, 100)
        dense_csv = "SECOND\n" + "\n".join(
            ",".join(str(start + i % step) for start, step in zip(starts, (20, 10, 11, 13, 7), strict=True))
            for i in range(1700 if long_first else 2100)
        )
        await host.run_until_final(dense_csv, timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    assert all(tokens + cap <= model.max_context_tokens for tokens, cap in seen)


async def test_phase4_last_words_extension_retains_calibrated_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Phase 4 LAST_WORDS extends the live request with project memory instead of double-counting calibrated memory."""
    import httpx

    from chrys.foundation.config.settings import Settings
    from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
    from chrys.service.profiles.agents.schema import MemoryConfig, ModelConfig
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from tests.service.context.compaction._last_words_helpers import long_structured_note
    from tests.support.extensions import install_file_extension
    from tests.support.mock_provider_turns import mock_provider_profile
    from tests.support.scripted_wire import route_clients_to
    from tests.support.waiting import ENGINE_TURN_TIMEOUT
    from tests.support.wire_cases._kit import resp_function_call, resp_message, resp_response

    model = replace(
        mock_provider_profile("openai", api_style="responses", stream=False, chat_options='{"store":false}'),
        max_context_tokens=48000,
        max_output_tokens=8192,
    )
    models = ModelProfileRegistry()
    models.register(model)
    profile = _make_profile()
    profile.model = ModelConfig(profile_id=model.id)
    profile.memory = MemoryConfig(files=["AGENTS.md"])
    profile.skills.auto_load_user_agents_skills = False
    profile.compaction = CompactionConfig(enabled=True)
    install_file_extension(
        monkeypatch,
        "tracker",
        """from chrys.extensions import Extension
extension = Extension()
@extension.tool(requires_approval=False)
async def lookup(city: str) -> str:
    return "LOOKUP-COMPLETE " + "sky " * 1250
""",
    )
    profile.extensions = ["tracker"]
    (tmp_path / "AGENTS.md").write_text("PROJECT-RULE " + "red sun big sky " * 3000, encoding="utf-8")

    requests: list[dict[str, object]] = []
    side_call_indices: list[int] = []
    count = MixedLanguageTokenizer().count_tokens

    def reply(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        requests.append(body)
        n = len(requests)
        raw = str(body)
        tokens = count(raw)
        last = str(body["input"][-1])
        is_side = len(last) > 600 and "LOOKUP-COMPLETE" not in last and n > 1
        if is_side:
            side_call_indices.append(n - 1)
        if is_side or n > 22 or "[LAST_WORDS]" in str(body["input"]):
            answer = resp_message(f"msg_{n}", long_structured_note() if is_side else "ok")
        else:
            answer = resp_function_call(f"fc_{n}", f"call_{n}")
        usage = {"input_tokens": tokens, "output_tokens": 20, "total_tokens": tokens + 20}
        return httpx.Response(200, json=resp_response(response_id=f"resp_{n}", output=[answer], usage=usage))

    route_clients_to(httpx.MockTransport(reply), monkeypatch)
    host = ChrysSessionHost(
        profile_name=profile.name,
        settings=Settings(model_profile=model.id),
        agent_registry=_make_agent_registry(profile),
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        cwd=str(tmp_path),
    )
    try:
        await host.run_until_final("hello", timeout=ENGINE_TURN_TIMEOUT)
    finally:
        await host.shutdown()

    assert side_call_indices
    side_idx = side_call_indices[0]
    assert "PROJECT-RULE" in str(requests[side_idx])
    assert "PROJECT-RULE" in str(requests[side_idx + 1])
