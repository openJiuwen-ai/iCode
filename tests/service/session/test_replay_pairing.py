# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Occurrence-level associations shared by the two transcript replay clients."""

from __future__ import annotations

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.service.session.replay_pairing import index_replay_tools


def test_reused_ids_keep_original_coordinates_and_do_not_cross_markers() -> None:
    call = {"type": "function_call", "call_id": "x"}
    result = {"type": "function_result", "call_id": "x"}
    messages = [
        {"role": "assistant", "contents": ["ignored", call, dict(call)]},
        {"role": "tool", "contents": [None, result]},
        {"role": "assistant", "additional_properties": {HistoryMarkerKind.KEY: ""}, "contents": [dict(call)]},
        {"role": "assistant", "contents": [dict(result), dict(call)]},
    ]

    index = index_replay_tools(messages, malformed_id="stringify")

    assert index.result_for_call == {(0, 1): (1, 1), (0, 2): None, (3, 1): (3, 0)}
    assert index.call_for_result == {(1, 1): (0, 1), (3, 0): (3, 1)}
    assert not index.standalone_hosted_results


def test_standalone_hosted_results_include_unconsumed_and_out_of_exchange_outputs_in_order() -> None:
    orphan = {"type": "hosted_tool_result", "call_id": "x"}
    extra = {"type": "function_result", "call_id": "x", "provider_hosted": True}
    messages = [
        {"role": "tool", "contents": [orphan]},
        {"role": "assistant", "contents": [{"type": "hosted_tool_call", "call_id": "x"}]},
        {"role": "tool", "contents": [dict(orphan), extra, {"type": "function_result", "call_id": "x"}]},
        {"role": "assistant", "additional_properties": {HistoryMarkerKind.KEY: ""}, "contents": [dict(orphan)]},
        {"role": "user", "contents": [dict(orphan)]},
    ]

    index = index_replay_tools(messages, malformed_id="treat_as_none")

    assert index.call_for_result == {(2, 0): (1, 0)}
    assert list(index.standalone_hosted_results) == [(0, 0), (2, 1)]
    assert index.standalone_hosted_results[(0, 0)] is orphan
    assert index.standalone_hosted_results[(2, 1)] is extra


def test_malformed_id_policy_selects_which_hosted_result_stands_alone() -> None:
    messages = [
        {"role": "assistant", "contents": [{"type": "legacy", "call_id": 7, "informational_only": True}]},
        {"role": "tool", "contents": [{"type": "hosted_tool_result", "call_id": key} for key in ("7", None)]},
    ]

    acp = index_replay_tools(messages, malformed_id="treat_as_none")
    tui = index_replay_tools(messages, malformed_id="stringify")

    assert acp.result_for_call == {(0, 0): (1, 1)}
    assert list(acp.standalone_hosted_results) == [(1, 0)]
    assert tui.result_for_call == {(0, 0): (1, 0)}
    assert list(tui.standalone_hosted_results) == [(1, 1)]
