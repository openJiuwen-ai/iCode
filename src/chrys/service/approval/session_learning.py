# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Run the offline approval learner against one saved session."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
from dataclasses import asdict, dataclass, replace
from typing import TYPE_CHECKING

from chrys.foundation.platform.files import atomic_write_owner_only_bytes, secure_open_owner_only_binary
from chrys.foundation.util.lock import FileLock
from chrys.service.approval.baseline_evidence import Example
from chrys.service.approval.baseline_history import read_examples
from chrys.service.approval.baseline_learning import batches, learn
from chrys.service.approval.baseline_model import PROMPT
from chrys.service.workspaces.registry import WorkspaceRegistry

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.service.approval.baselines import BaselineStore
    from chrys.service.profiles.models.schema import ModelProfile


# Keep current evidence plus a bounded history for profile changes and edited guidance.
_MAX_OTHER_FINGERPRINTS = 4096


@dataclass(frozen=True)
class LearningResult:
    examples: int
    missing: int
    suggestions: int


def saved_examples(config_dir: Path, folder: Path, selected: str, expected_hash: str | None = None) -> list[Example]:
    """Read the selected save. Only manual learning may request the latest revision."""
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Unknown session")
    registry = WorkspaceRegistry(config_dir / "workspaces.json").snapshot()
    return read_examples(folder, selected=selected, registry=registry, expected_hash=expected_hash)


def _fingerprint(item: Example, profile: ModelProfile) -> str:
    # Include the guidance and effective model so a corrected record can be reconsidered.
    data = json.dumps([1, profile.id, profile.provider, profile.model_id, asdict(item)], sort_keys=True)
    return hashlib.sha256(data.encode()).hexdigest()


def _completed(path: Path) -> list[str]:
    try:
        with secure_open_owner_only_binary(path) as handle:
            values = json.load(handle)
    except OSError as exc:
        if exc.errno != errno.ENOENT:
            raise
        return []
    except ValueError:
        return []
    return [key for key in values if isinstance(key, str)] if isinstance(values, list) else []


def _pending_evidence(
    path: Path, eligible: list[Example], profile: ModelProfile
) -> tuple[dict[Example, str], set[str]]:
    keys = {item: _fingerprint(item, profile) for item in eligible}
    return keys, set(_completed(path)).intersection(keys.values())


def _save_progress(path: Path, completed: set[str]) -> None:
    if not path.parent.is_dir():
        return
    with FileLock(path.with_suffix(".lock"), timeout=2):
        # Merge with the latest checkpoint in case another worker saved a different profile.
        other = [key for key in _completed(path) if key not in completed]
        retained = other[-_MAX_OTHER_FINGERPRINTS:] + sorted(completed)
        atomic_write_owner_only_bytes(path, json.dumps(retained).encode())


async def learn_examples(
    examples: list[Example],
    store: BaselineStore,
    profile: ModelProfile,
    anchors: str,
    *,
    checkpoint: Path | None = None,
) -> LearningResult:
    """Extract reviewable candidates and apply supported withdrawals."""
    from chrys.kernel import Message
    from chrys.service.llm.clients import scoped_client
    from chrys.service.llm.one_shot import get_final_response
    from chrys.service.profiles.models.options import effective_chat_options

    missing = sum(e.context == "missing" and not e.can_withdraw for e in examples)
    # Process all withdrawals, even if every positive was already sent to the model.
    negatives = [item for item in examples if item.can_withdraw]
    if negatives:
        conflicts = tuple(x.counterexample() for x in negatives if not x.session_only)
        withdrawals = tuple(x.session_withdrawal() for x in negatives if x.session_only)
        narrowed = await asyncio.to_thread(store.withdraw, conflicts, withdrawals)
        if narrowed:
            # Apply the same scope when filtering this run's model suggestions.
            negatives = [replace(x, session_only=True) if x.id in narrowed else x for x in negatives]

    eligible = [item for item in examples if item.can_suggest]
    completed: set[str] = set()
    keys: dict[Example, str] = {}
    if checkpoint is not None:
        keys, completed = await asyncio.to_thread(_pending_evidence, checkpoint, eligible, profile)
        eligible = [item for item in eligible if keys[item] not in completed]
    if not eligible:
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

        # Manual runs deliberately reconsider the entire selection. Automatic runs
        # checkpoint only batches whose suggestions have been validated and saved.
        groups = batches(eligible, anchors) if checkpoint is not None else [eligible]
        suggestions = 0
        changed = False
        try:
            for batch in groups:
                rules = await learn(
                    [*batch, *negatives], anchors, extract, previous=await asyncio.to_thread(store.load)
                )
                await asyncio.to_thread(store.propose, rules)
                suggestions += len(rules)
                if checkpoint is not None:
                    completed.update(keys[item] for item in batch)
                    changed = True
        finally:
            if changed and checkpoint is not None:
                await asyncio.to_thread(_save_progress, checkpoint, completed)
    return LearningResult(len(examples), missing, suggestions)
