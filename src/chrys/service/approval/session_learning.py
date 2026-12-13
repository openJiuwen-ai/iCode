# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Run the offline approval learner against one saved session."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import logging
from dataclasses import asdict, dataclass, replace
from typing import TYPE_CHECKING

from chrys.foundation.platform.files import atomic_write_owner_only_bytes, secure_open_owner_only_binary
from chrys.foundation.util.lock import FileLock
from chrys.service.approval.baseline_evidence import Example
from chrys.service.approval.baseline_history import read_examples
from chrys.service.approval.baseline_learning import batches, learn_batches
from chrys.service.approval.baseline_model import PROMPT, InvalidBaselineResponse
from chrys.service.workspaces.registry import WorkspaceRegistry

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable
    from pathlib import Path

    from chrys.service.approval.baselines import BaselineStore
    from chrys.service.profiles.models.schema import ModelProfile


logger = logging.getLogger(__name__)
# Each run already includes one format repair. Allow one later automatic run.
_MAX_FORMAT_FAILURES = 2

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


def _read_progress(path: Path) -> tuple[list[str], dict[str, int]]:
    """Read old success-only lists and checkpoints with separate format failure counts."""
    try:
        with secure_open_owner_only_binary(path) as handle:
            values = json.load(handle)
    except OSError as exc:
        if exc.errno != errno.ENOENT:
            raise
        return [], {}
    except ValueError:
        return [], {}
    counts = {}
    if isinstance(values, dict):
        failures = values.get("format_failures")
        if isinstance(failures, dict):
            counts = {key: n for key, n in failures.items() if type(n) is int and n > 0}
        values = values.get("completed")
    completed = [key for key in values if isinstance(key, str)] if isinstance(values, list) else []
    return completed, counts


def _completed(path: Path) -> list[str]:
    return _read_progress(path)[0]


def _pending_evidence(
    path: Path, eligible: list[Example], profile: ModelProfile
) -> tuple[dict[Example, str], set[str]]:
    keys = {item: _fingerprint(item, profile) for item in eligible}
    completed, failures = _read_progress(path)
    done = set(completed)
    pending = {
        item: key for item, key in keys.items() if key not in done and failures.get(key, 0) < _MAX_FORMAT_FAILURES
    }
    # Exhausted failures no longer occur in pending but still need their budget.
    return pending, set(keys.values())


def _retain_current(keys: Iterable[str], current: set[str]) -> list[str]:
    active, other = [], []
    for key in keys:
        (active if key in current else other).append(key)
    return other[-_MAX_OTHER_FINGERPRINTS:] + active


def _save_progress(
    path: Path, completed: set[str], failed: set[str] | None = None, current: set[str] | None = None
) -> None:
    if not path.parent.is_dir():
        return
    with FileLock(path.with_suffix(".lock"), timeout=2):
        # Merge under the same lock. A concurrent success wins over a format failure.
        previous, failures = _read_progress(path)
        if current is None:
            current = completed
        previous.extend(sorted(completed.difference(previous)))
        for key in failed or ():
            failures[key] = min(_MAX_FORMAT_FAILURES, failures.get(key, 0) + 1)
        for key in previous:
            failures.pop(key, None)
        retained = _retain_current(previous, current)
        if failures:
            recent = {key: failures[key] for key in _retain_current(failures, current)}
            data = json.dumps({"completed": retained, "format_failures": recent})
        else:
            data = json.dumps(retained)
        atomic_write_owner_only_bytes(path, data.encode())


class _LearningPaused(Exception):
    """The next automatic request, including a format retry, was not sent."""


async def learn_examples(
    examples: list[Example],
    store: BaselineStore,
    profile: ModelProfile,
    anchors: str,
    *,
    checkpoint: Path | None = None,
    paused: asyncio.Event | None = None,
    on_withdrawals: Callable[[int], None] | None = None,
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
        if on_withdrawals is not None:
            on_withdrawals(len(negatives))
        if narrowed:
            # Apply the same scope when filtering this run's model suggestions.
            negatives = [replace(x, session_only=True) if x.id in narrowed else x for x in negatives]

    eligible = [item for item in examples if item.can_suggest]
    current: set[str] = set()
    keys: dict[Example, str] = {}
    if checkpoint is not None:
        keys, current = await asyncio.to_thread(_pending_evidence, checkpoint, eligible, profile)
        eligible = list(keys)
    groups = list(batches(eligible, anchors))
    if not groups or (paused is not None and paused.is_set()):
        return LearningResult(len(examples), missing, 0)

    async with scoped_client(profile) as client:

        async def extract(payload: str) -> str:
            if paused is not None and paused.is_set():
                raise _LearningPaused
            response = await get_final_response(
                client,
                [Message("system", [PROMPT]), Message("user", [payload])],
                stream=profile.stream,
                options=effective_chat_options(profile),
                timeout=profile.http_read_timeout,
            )
            return response.text or ""

        # Manual learning reconsiders all batches together, including any automatic failures.
        if checkpoint is None:
            rules = await learn_batches(groups, negatives, extract, previous=await asyncio.to_thread(store.load))
            await asyncio.to_thread(store.propose, rules)
            return LearningResult(len(examples), missing, len(rules))

        suggestions = 0
        completed: set[str] = set()
        failed: set[str] = set()
        try:
            for batch in groups:
                if paused is not None and paused.is_set():
                    break
                previous = await asyncio.to_thread(store.load)
                try:
                    rules = await learn_batches([batch], negatives, extract, previous=previous)
                except _LearningPaused:
                    break
                except InvalidBaselineResponse:
                    # Only malformed output is local to a batch. Transport and storage
                    # errors abort this run without spending the format retry budget.
                    failed.update(keys[item] for item in batch)
                    logger.warning("Skipped one automatic approval learning batch after two invalid responses")
                    continue
                await asyncio.to_thread(store.propose, rules)
                suggestions += len(rules)
                completed.update(keys[item] for item in batch)
        finally:
            if failed or completed:
                await asyncio.to_thread(_save_progress, checkpoint, completed, failed, current)
    return LearningResult(len(examples), missing, suggestions)
