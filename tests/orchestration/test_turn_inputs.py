# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Admission receipts must not require an attached UI or a completed turn."""

import asyncio

import pytest

from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import AgentProfileSwitch, Error, SessionOnlySwitch, UserMessage, UserRetry, Warning
from chrys.sdk import SessionSettings, TurnInputs


@pytest.mark.asyncio
async def test_started_receipt_snapshots_prepared_message_and_ignores_another_task() -> None:
    bus = EventBus()
    contents = ["expanded"]

    async def admit(event: UserMessage) -> None:
        await asyncio.create_task(bus.publish(Error(code="hook_blocked")))
        event.prepared_contents = contents
        event.started_turn = True

    await bus.subscribe(UserMessage, admit)
    message = UserMessage(text="typed", client_message_id="opener")
    receipt = await TurnInputs(bus).submit(message)
    contents.clear()
    assert receipt.status == "started"
    assert receipt.client_message_id == "opener"
    assert receipt.contents == ("expanded",)
    assert receipt.refusal is None


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", [Warning(code="sub_agent_paused"), Error(code="hook_blocked")])
async def test_retry_refusal_is_scoped_to_one_submission(reason: Error | Warning) -> None:
    bus = EventBus()
    inputs = TurnInputs(bus)

    async def admit(event: UserRetry) -> None:
        event.accepted = bool(event.text)
        if not event.accepted:
            await bus.publish(reason)

    await bus.subscribe(UserRetry, admit)
    first = await inputs.submit(UserRetry())
    assert first.status == "refused" and first.refusal is reason
    second = await inputs.submit(UserRetry(text="try again", client_message_id="note"))
    assert second.status == "retry" and second.refusal is None
    assert second.client_message_id == "note"


@pytest.mark.asyncio
@pytest.mark.parametrize("queued", [True, False])
async def test_nested_submission_owns_its_refusal(queued: bool) -> None:
    bus = EventBus()
    inputs = TurnInputs(bus)
    nested = []

    async def fallback() -> None:
        nested.append(await inputs.submit(UserMessage(text="inner")))

    async def on_error(error: Error) -> None:
        if error.message == "outer":
            await fallback()

    async def admit(event: UserMessage) -> None:
        if event.text == "outer" and queued:
            event.queued = True
            await fallback()
        else:
            await bus.publish(Error(code="hook_blocked", message=event.text))

    await bus.subscribe(Error, on_error)
    await bus.subscribe(UserMessage, admit)
    outer = await inputs.submit(UserMessage(text="outer"))
    assert nested[0].refusal.message == "inner"
    if queued:
        assert outer.status == "queued" and outer.refusal is None
    else:
        assert outer.status == "refused" and outer.refusal.message == "outer"


@pytest.mark.asyncio
@pytest.mark.parametrize("settings_first", [True, False])
async def test_nested_input_and_settings_keep_their_own_errors(settings_first: bool) -> None:
    bus = EventBus()
    settings = SessionSettings(bus)
    inputs = TurnInputs(bus)
    nested = []

    async def switch_agent(event: AgentProfileSwitch) -> None:
        await bus.publish(Error(code="profile_not_found"))

    async def switch_model(event: SessionOnlySwitch) -> None:
        await bus.publish(Error(code="model_profile_not_found"))

    async def switch(use_settings: bool) -> Error:
        if use_settings:
            return (await settings.apply(AgentProfileSwitch(profile_name="missing"))).result
        return (await inputs.submit(SessionOnlySwitch(model_profile="missing"))).refusal

    outer_code = "profile_not_found" if settings_first else "model_profile_not_found"

    async def fallback(error: Error) -> None:
        if error.code == outer_code:
            nested.append(await switch(not settings_first))

    await bus.subscribe(Error, fallback)
    await bus.subscribe(AgentProfileSwitch, switch_agent)
    await bus.subscribe(SessionOnlySwitch, switch_model)
    outer = await switch(settings_first)
    assert outer.code == outer_code
    assert {outer.code, nested[0].code} == {"profile_not_found", "model_profile_not_found"}
