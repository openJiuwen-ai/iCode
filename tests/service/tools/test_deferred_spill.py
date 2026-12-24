# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A shortened tool result is saved to a file only once its review commits that same text."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from chrys.foundation.platform.output_capture import CapturedOutput, capture_limit_footer
from chrys.foundation.tool_result_metadata import tool_payload_observation
from chrys.service.tools.spill import (
    bound_process_output,
    bound_result_text_deferred,
    close_deferred_spills,
    commit_deferred_spills,
    open_deferred_spills,
)

_LONG = "\n".join(f"line {i} of the result" for i in range(2000))


def _run(tmp_path: Path, committed: str | None) -> tuple[str, list[Path]]:
    async def scenario() -> tuple[str, list[Path]]:
        holder, token = open_deferred_spills(review=True)
        try:
            observation = {}
            with tool_payload_observation.set(observation):
                shown = await bound_result_text_deferred(_LONG, 100, tmp_path, "ext")
            assert not list(tmp_path.rglob("*.txt")), "nothing is written before the review ends"
            final = await commit_deferred_spills(holder, shown if committed is None else committed)
        finally:
            close_deferred_spills(token)
        files = list(tmp_path.rglob("*.txt"))
        if committed is None:
            assert observation["artifact_id"] == files[0].name
            assert observation["original_bytes"] == len(_LONG.encode())
        else:
            assert "artifact_id" not in observation
        return final, files

    return asyncio.run(scenario())


def test_unchanged_result_is_saved_after_review(tmp_path: Path) -> None:
    final, files = _run(tmp_path, None)
    assert len(files) == 1
    assert files[0].read_text(encoding="utf-8") == _LONG
    assert str(files[0]) in final


def test_withheld_or_rewritten_result_saves_nothing(tmp_path: Path) -> None:
    assert _run(tmp_path, "") == ("", [])
    assert _run(tmp_path, "rewritten") == ("rewritten", [])


def test_without_a_review_scope_the_result_is_saved_at_once(tmp_path: Path) -> None:
    text = asyncio.run(bound_result_text_deferred(_LONG, 100, tmp_path, "ext"))
    assert len(list(tmp_path.rglob("*.txt"))) == 1
    assert "saved to" in text


@pytest.mark.parametrize("changed", [True, False])
async def test_process_spills_only_after_unchanged_review(tmp_path: Path, changed: bool) -> None:
    captures = (CapturedOutput(b"a", b"b", 100_000),)
    text = _LONG + "\n[exit_code: 3]"
    lead = "Error: process failed.\n"
    holder, token = open_deferred_spills(review=True)
    try:
        shown = await bound_process_output(tmp_path, "shell", text, 400, captures, lead=lead)
        assert not list(tmp_path.rglob("*.txt"))
        assert shown.startswith(lead) and shown.endswith(f"{capture_limit_footer(captures)}\n[exit_code: 3]")
        final = await commit_deferred_spills(holder, "replacement" if changed else shown)
    finally:
        close_deferred_spills(token)
    if changed:
        assert final == "replacement" and not list(tmp_path.rglob("*.txt"))
    else:
        (file,) = tmp_path.rglob("*.txt")
        assert file.read_text(encoding="utf-8") == text
        assert str(file) in final and final.startswith(lead) and final.endswith("[exit_code: 3]")
