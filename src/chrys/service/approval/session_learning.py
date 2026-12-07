# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Run the offline approval learner against one saved session."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import TYPE_CHECKING

from chrys.service.approval.baseline_learning import PROMPT, Example, learn, read_examples
from chrys.service.approval.baselines import Counterexample
from chrys.service.workspaces.registry import WorkspaceRegistry

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.service.approval.baselines import BaselineStore
    from chrys.service.profiles.models.schema import ModelProfile


@dataclass(frozen=True)
class LearningResult:
    examples: int
    missing: int
    suggestions: int


def saved_examples(config_dir: Path, folder: Path, selected: str) -> list[Example]:
    """Take the evidence snapshot for a particular saved session."""
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Unknown session")
    registry = WorkspaceRegistry(config_dir / "workspaces.json").snapshot()
    return read_examples(folder, selected=selected, registry=registry)


async def learn_examples(
    examples: list[Example], store: BaselineStore, profile: ModelProfile, anchors: str
) -> LearningResult:
    """Extract reviewable candidates and apply supported withdrawals."""
    from chrys.kernel import Message
    from chrys.service.llm.clients import scoped_client
    from chrys.service.llm.one_shot import get_final_response
    from chrys.service.profiles.models.options import effective_chat_options

    missing = sum(e.context == "missing" for e in examples)
    if not examples:
        return LearningResult(0, 0, 0)
    negatives = [x for x in examples if x.source == "negative" and x.context != "missing"]
    if negatives:
        conflicts = tuple(
            Counterexample(x.root, x.workspace, x.operation, x.path, x.id) for x in negatives if not x.session_only
        )
        withdrawals = tuple(x.session_withdrawal() for x in negatives if x.session_only)
        await asyncio.to_thread(store.update, [], conflicts=conflicts, session_withdrawals=withdrawals)
        if len(negatives) == len(examples):
            return LearningResult(len(examples), missing, 0)

    async with scoped_client(profile) as client:

        async def extract(payload: str) -> str:
            response = await get_final_response(
                client,
                [Message("system", [PROMPT]), Message("user", [payload])],
                stream=profile.stream,
                options=effective_chat_options(profile),
                timeout=profile.http_read_timeout,
            )
            return response.text or ""

        rules = await learn(examples, anchors, extract, previous=await asyncio.to_thread(store.load))
    if rules:
        await asyncio.to_thread(store.update, rules)
    return LearningResult(len(examples), missing, len(rules))
