# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Persisted tool-result facts exposed to extension observers."""

from __future__ import annotations

from chrys.extensions import ObservedResult, RequestResult
from chrys.foundation.tool_result_metadata import (
    TOOL_FAILED_METADATA_KEY,
    TOOL_RESULT_FACTS_KEY,
    TOOL_RESULT_METADATA_KEY,
    merge_tool_result_facts,
)
from chrys.kernel import Content
from chrys.service.extension_events import request_result_facts


def test_sdk_result_fields_default_to_unknown() -> None:
    result = RequestResult("c", None, "text")
    assert (result.kind, result.target_binding_id, result.status) == (None, None, "unknown")
    assert (result.truncated, result.withheld) == (None, None)
    assert "target_binding_id" in ObservedResult.__dataclass_fields__


def test_merge_is_first_write_wins_and_skips_empty() -> None:
    props: dict[str, object] = {}
    merge_tool_result_facts(props, kind=None, target_binding_id="")
    assert TOOL_RESULT_FACTS_KEY not in props
    merge_tool_result_facts(props, kind="shell", truncated=True)
    merge_tool_result_facts(props, kind="other", withheld=True)
    assert props[TOOL_RESULT_FACTS_KEY] == {"kind": "shell", "truncated": True, "withheld": True}


def test_request_facts_round_trip_and_legacy_stays_unknown() -> None:
    props: dict[str, object] = {TOOL_RESULT_METADATA_KEY: {TOOL_FAILED_METADATA_KEY: True}}
    merge_tool_result_facts(props, kind="mcp", target_binding_id="b1", truncated=True)
    item = Content.from_function_result("c", result="x", additional_properties=props)
    facts = request_result_facts(item)
    assert facts == {
        "kind": "mcp",
        "target_binding_id": "b1",
        "truncated": True,
        "withheld": None,
        "status": "failed",
    }
    legacy = request_result_facts(Content.from_function_result("c", result="x"))
    assert legacy["kind"] is None and "status" not in legacy


def test_request_status_preserves_explicit_outcomes_and_normal_completions() -> None:
    legacy = Content.from_function_result(
        "c", result="ok", additional_properties={TOOL_RESULT_METADATA_KEY: {TOOL_FAILED_METADATA_KEY: False}}
    )
    assert request_result_facts(legacy)["status"] == "success"
    completed = Content.from_function_result("c", result="ok")
    merge_tool_result_facts(completed.additional_properties, truncated=False, withheld=False)
    assert request_result_facts(completed)["status"] == "success"
