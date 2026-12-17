# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Run shell commands and reopen persisted mutation records."""

from __future__ import annotations

import asyncio
import json
import subprocess
from pathlib import Path

from chrys.foundation.platform.process import windows_hidden_subprocess_kwargs
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
from chrys.service.mutations.tracker import MutationTracker


def run_git(root: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=root, stdin=subprocess.DEVNULL, capture_output=True, check=True)


async def run_and_reopen(
    root: Path,
    command: str | tuple[str, ...],
    *argv: str,
    shell: str = "shell",
    policy: SnapshotPolicy | None = None,
    workflow: bool = False,
    split_turns: bool = False,
) -> MutationTracker:
    store = SnapshotStore(root.parent / "session", policy=policy)
    tracker = MutationTracker(store)
    if workflow:
        tracker.start_workflow_run("run")
    else:
        tracker.start_turn(1)
    for i, step in enumerate((command,) if isinstance(command, str) else command):
        if i and split_turns:
            tracker.start_turn(i + 1)
        ctx = await prepare_mutation_tracking(tracker, shell, {"command": step}, str(i), True, str(root))
        await asyncio.to_thread(
            subprocess.run,
            argv or ("/bin/sh", "-c", step),
            cwd=root,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            **windows_hidden_subprocess_kwargs(),
        )
        await finalize_mutation_tracking(tracker, ctx, str(i))
    tracker.cleanup_unused_snapshots()
    return MutationTracker.deserialize(json.loads(json.dumps(tracker.serialize())), store)
