# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The gate on a session without saved state, and its hold after a failed automatic maintenance attempt."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import asyncio

import pytest
from brief_testing import RecordedModel, open_gate, record_test_run
from plugins.brief.scripts.brief.implementation.gate.controller import STATE, GateError
from plugins.brief.scripts.brief.implementation.model_calls.policy import ModelCallError


class DownModel:
    """Every request fails at once, as a provider that rejects it does."""

    def __init__(self):
        self.calls = 0

    async def complete(self, **request):
        self.calls += 1
        raise ModelCallError("provider_error")


class HungModel:
    """A request never returns: only the caller's cancellation ends it."""

    def __init__(self):
        self.entered = asyncio.Event()

    async def complete(self, **request):
        self.entered.set()
        await asyncio.Event().wait()


def _retry(gate):
    return gate.state()[STATE].get("maintenance_retry")


async def _held_gate(tmp_path, model):
    """A gate at a fixed clock with one test run recorded and nothing maintained yet."""
    gate, session = await open_gate(tmp_path.resolve(), model)
    now = [1000.0]
    gate.clock = lambda: now[0]
    await record_test_run(session)
    return gate, session, now


async def test_review_without_saved_state_is_skipped(tmp_path):
    # A session whose first input is a /brief command has captured no task text.
    gate, _ = await open_gate(tmp_path.resolve(), RecordedModel())

    assert STATE not in gate.state()
    assert (await gate.review_brief())["reason"] == "no_brief"


async def test_update_without_saved_state_names_the_missing_input(tmp_path):
    gate, _ = await open_gate(tmp_path.resolve(), RecordedModel())

    with pytest.raises(GateError, match="No captured user input"):
        await gate.update_brief()


async def test_request_bookkeeping_without_saved_state(tmp_path):
    gate, _ = await open_gate(tmp_path.resolve(), RecordedModel())

    gate.acknowledge_request(0)
    gate.confirm_inspection(["R1"])
    gate.begin_request()
    assert gate.pending_brief() is None
    assert STATE not in gate.state()


async def test_failed_automatic_attempt_holds_off_the_next(tmp_path):
    model = DownModel()
    gate, _, now = await _held_gate(tmp_path, model)

    first = await gate.automatic_brief()

    assert first["maintenance_error"] == "provider_error"
    assert model.calls == 1
    assert _retry(gate) == {"failures": 1, "not_before": 1060.0}
    # The next tool call lands inside the hold: no request, and the window is kept.
    assert await gate.automatic_brief() is None
    assert model.calls == 1
    assert gate.state()[STATE]["retry_through_seq"] == 1

    now[0] = 1060.0
    await gate.automatic_brief()

    assert model.calls == 2
    assert _retry(gate) == {"failures": 2, "not_before": 1180.0}


async def test_hold_grows_to_a_quarter_of_an_hour(tmp_path):
    gate, _, now = await _held_gate(tmp_path, DownModel())

    holds = []
    for _ in range(7):
        await gate.automatic_brief()
        holds.append(_retry(gate)["not_before"] - now[0])
        now[0] = _retry(gate)["not_before"]

    assert holds == [60, 120, 240, 480, 900, 900, 900]


async def test_cancelled_attempt_is_held_like_a_failed_one(tmp_path):
    # The host times a callback out from outside: the hung request never reaches an except clause.
    model = HungModel()
    gate, _, now = await _held_gate(tmp_path, model)

    attempt = asyncio.create_task(gate.automatic_brief())
    await asyncio.wait_for(model.entered.wait(), 15)
    assert not attempt.done()
    # Saved before the request, so a process that dies here still finds the attempt counted.
    assert _retry(gate) == {"failures": 1, "not_before": 1060.0}
    now[0] = 1240.0  # the callback's whole budget passes before the host gives up
    attempt.cancel()
    with pytest.raises(asyncio.CancelledError):
        await attempt

    # Timed from the end of the attempt: a hold stamped at its start would already have lapsed.
    assert _retry(gate) == {"failures": 1, "not_before": 1300.0}
    model.entered.clear()
    assert await gate.automatic_brief() is None
    assert not model.entered.is_set()


async def test_turn_end_respects_the_hold_and_keeps_the_window(tmp_path):
    model = DownModel()
    gate, session, _ = await _held_gate(tmp_path, model)
    await gate.automatic_brief()
    await record_test_run(session, step=2)

    assert await gate.finish_turn() is None

    assert model.calls == 1
    assert gate.state()[STATE]["retry_through_seq"] == 2


async def test_explicit_update_retries_inside_the_hold_and_success_ends_it(tmp_path):
    model = DownModel()
    gate, _, _ = await _held_gate(tmp_path, model)
    await gate.automatic_brief()

    failed = await gate.update_brief()

    assert failed["maintenance_error"] == "provider_error"
    assert model.calls == 2
    # An explicit call neither lengthens nor ends the hold while it still fails.
    assert _retry(gate) == {"failures": 1, "not_before": 1060.0}

    gate.model = RecordedModel()
    recovered = await gate.update_brief()

    assert recovered["outcome"] == "updated"
    assert recovered["maintenance_error"] == ""
    assert _retry(gate) is None
    assert "retry_through_seq" not in gate.state()[STATE]


async def test_hold_from_a_clock_that_moved_back_has_lapsed(tmp_path):
    model = DownModel()
    gate, _, now = await _held_gate(tmp_path, model)
    await gate.automatic_brief()

    now[0] = 0.0  # the saved hold now lies further ahead than the longest hold
    await gate.automatic_brief()

    assert model.calls == 2


async def test_new_user_input_ends_the_hold(tmp_path):
    model = DownModel()
    gate, _, _ = await _held_gate(tmp_path, model)
    await gate.automatic_brief()
    assert _retry(gate) is not None

    gate.capture_user_input("m2", "Also handle empty input.")

    assert _retry(gate) is None
    # The changed task is extracted again at once; that request failing starts a hold of its own.
    with pytest.raises(GateError, match="requirement refresh failed"):
        await gate.automatic_brief()
    assert model.calls == 2
    assert _retry(gate) == {"failures": 1, "not_before": 1060.0}


async def test_first_failed_extraction_does_not_announce_ready(tmp_path):
    gate, session = await open_gate(tmp_path, DownModel())
    gate.capture_user_input("m1", "Correct the sum.")
    result = await gate.update_requirements()
    assert result["outcome"] == "requirements_incomplete"
    assert "provider_error" in result["reason"]
    assert gate.pending_brief()
    assert gate.requirements_missing(session)


async def test_failed_extraction_retry_does_not_request_another_retry(tmp_path):
    gate, session = await open_gate(tmp_path, DownModel())
    gate.capture_user_input("m1", "Correct the sum.")
    assert "Retry once" in (await gate.update_requirements())["next_step"]
    result = await gate.update_requirements()
    assert result["outcome"] == "requirements_incomplete" and gate.requirements_missing(session)
    assert result["next_step"].startswith("Continue the task")
