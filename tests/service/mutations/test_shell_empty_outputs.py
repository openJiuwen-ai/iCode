# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Check ownership of empty files after POSIX commands and concurrent writes."""

from __future__ import annotations

import asyncio
import os
import subprocess
from pathlib import Path

import pytest

from chrys.foundation.platform import get_platform
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from chrys.service.mutations.types import RollbackExclusionReason
from tests.service.mutations.shell_capture import run_and_reopen
from tests.support.symlinks import symlink_or_skip

pytestmark = pytest.mark.skipif(get_platform().is_windows, reason="POSIX shell control operators")
_BSD_TOUCH = pytest.mark.skipif(not get_platform().is_macos, reason="BSD touch time operand")


@pytest.mark.parametrize(
    ("command", "external"),
    [
        ("true || printf shell > peer", "peer"),
        ("true || touch peer", "peer"),
        ("false && touch peer; true", "peer"),
        ("true || (true) > peer", "peer"),
        ("true || (true; touch peer)", "peer"),
        ("< missing > peer; true", "peer"),
        ("(true) < missing > peer; true", "peer"),
        ("( (true) > peer ) < missing; true", "peer"),
        ("( (true) > peer ) > sub; true", "peer"),
        ("mkdir out; ( (true) > peer ) > out; true", "peer"),
        ("ln -s sub log; ( (true) > peer ) > log; true", "peer"),
        ("( (true) > peer ) > missing/out; true", "peer"),
        ("touch peer > sub; true", "peer"),
        ("> sub > peer; true", "peer"),
        ("(rm peer) > peer", "peer"),
        ("(mv peer other) > peer", "peer"),
        ("(mv via/peer other) > peer", "peer"),
        ("touch peer\r\ntouch other", "peer"),
        ("touch peer\\\nother", "peer\nother"),
        ("PATH=/nonexistent; touch peer; true", "peer"),
        ("touch () ( true ); touch peer", "peer"),
        ("cd sub; touch sub/peer; true", "sub/peer"),
        ("cd sub && mv ../sub ../moved && touch peer", "sub/peer"),
        ("rm alias && mkdir alias && touch alias/peer", "sub/peer"),
        ("ln -s sub/dir x && touch x/../peer", "peer"),
        ("ln -s sub/dir x && > x/../peer", "peer"),
        ("ln -s sub/dir x && touch tmp && mv tmp x/../peer", "peer"),
        ("ln -s sub/dir x && cd x && cd -P .. && touch peer", "peer"),
        ("ln -s sub/dir x && cd -P x && cd .. && touch peer", "peer"),
        ("cd sub && OLDPWD=dir && cd - && touch peer", "peer"),
        ("cd sub && OLDPWD+=/sub/dir && cd - && touch peer", "peer"),
        ("true || true | (true) > peer", "peer"),
        ("true || echo $(true; touch peer; true)", "peer"),
        ("true || cat <<EOF\ntouch peer\nEOF", "peer"),
        ("false && touch peer &", "peer"),
        ("true || cd sub; touch peer", "sub/peer"),
        ("false && cd sub; > peer", "sub/peer"),
        ('f=sub; cd "$f"; touch peer', "peer"),
        ("cd sub; (true) > peer", "peer"),
        ("cd readonly; (true) > peer; true", "peer"),
        ("cd readonly; ( (true) > inner ) > peer || true", "peer"),
        ("cd sub && mv ../sub ../moved; touch peer", "peer"),
        ("mkdir new && cd new && mv ../new ../moved; touch peer", "peer"),
        ("cd sub/b && cd ../a && mv ../a ../../other/a; touch peer", "sub/b/peer"),
        ("cd sub/b && cd ../a && mv ../a ../../other/a; touch ../peer", "sub/peer"),
        ("touch -c peer", "peer"),
        pytest.param("touch 12211122 out", "12211122", marks=_BSD_TOUCH),
        pytest.param("touch -m 1221112201 out", "1221112201", marks=_BSD_TOUCH),
        pytest.param("touch -- 12211122 out", "12211122", marks=_BSD_TOUCH),
        pytest.param("touch -- 12211122 -out", "12211122", marks=_BSD_TOUCH),
        ("false && touch peer", "peer"),
        ("exit 0 && touch peer", "peer"),
        ("if false; then :; (true) > peer; fi", "peer"),
        ("touch peer && rm peer", "peer"),
        ("touch peer; rm p*", "peer"),
        ("touch peer && mv -f peer other", "peer"),
        ('f=other; touch "$f"', "$f"),
    ],
)
async def test_shell_cannot_claim_a_concurrent_empty_file(tmp_path: Path, command: str, external: str) -> None:
    root = tmp_path / "work"
    (root / "sub/dir").mkdir(parents=True)
    if "cd readonly" in command:
        (root / "readonly").mkdir(mode=0o500)
        if os.access(root / "readonly", os.W_OK):
            pytest.skip("requires a directory without write access")
    if "cd sub/b" in command:
        for directory in ("sub/a", "sub/b", "other"):
            (root / directory).mkdir()
    if "alias" in command:
        symlink_or_skip(root / "alias", Path("sub"), target_is_directory=True)
    if "via/" in command:
        symlink_or_skip(root / "via", Path("."), target_is_directory=True)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "call", True, str(root))
    result = await asyncio.to_thread(subprocess.run, ["/bin/sh", "-c", command], cwd=root, stdin=subprocess.DEVNULL)
    peer = root / external
    peer.parent.mkdir(exist_ok=True)
    peer.touch(exist_ok=False)
    await finalize_mutation_tracking(tracker, ctx, "call", tool_errored=result.returncode != 0)

    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    plan = tracker.get_rollback_plan()
    assert dict(plan.exclusions)[str(peer)] is RollbackExclusionReason.UNVERIFIED_CONTENT
    tracker.rollback_turns({1}, plan=plan)
    assert peer.read_bytes() == b""
    if external.isdigit():
        assert set(root.iterdir()) == {peer, root / "sub"}


@pytest.mark.parametrize("change_directory", ["cd foo bar", "cd -- foo bar"])
async def test_multi_operand_cd_cannot_prove_an_empty_output(tmp_path: Path, change_directory: str) -> None:
    root = tmp_path / "work"
    (root / "foo/bar").mkdir(parents=True)
    (root / "bar").mkdir()
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = f"cd foo && {change_directory} && touch -- -peer"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": command}, "call", True, str(root))
    # zsh replaces 'foo' in the current path. A peer writes at the guessed location.
    (root / "bar/-peer").touch()
    external = root / "foo/bar/-peer"
    external.touch()
    await finalize_mutation_tracking(tracker, ctx, "call")

    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    tracker.rollback_turns({1})
    assert external.read_bytes() == b""


@pytest.mark.parametrize(
    "command",
    [
        "touch empty",
        "touch -- empty",
        "touch -m empty",
        "touch -a empty",
        "touch temp && mv -- temp empty",
        "( (true) > empty ) > log",
        "touch empty; touch other",
        ": > empty",
        "> empty",
        "true || touch skipped; touch empty",
        "true || cd missing; touch empty",
        "cd sub && touch empty && cd .. && mv sub/empty ./",
        "touch empty && cd sub && mv ../empty ./",
    ],
)
async def test_explicit_empty_output_still_rolls_back(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    (root / "sub").mkdir(parents=True)
    tracker = await run_and_reopen(root, command)
    (output,) = root.rglob("empty")
    assert output.read_bytes() == b""
    tracker.rollback_turns({1})
    assert list(root.rglob("*")) == [root / "sub"]


async def test_removed_cwd_does_not_invalidate_independent_outputs(tmp_path: Path) -> None:
    root = tmp_path / "work"
    (root / "sub").mkdir(parents=True)
    (root / "sub/existing").write_bytes(b"old")
    tracker = await run_and_reopen(root, "echo hello > a && cd sub && touch existing && cd .. && rm -r sub && touch b")
    tracker.rollback_turns({1})
    assert not (root / "a").exists()
    assert not (root / "b").exists()
    assert (root / "sub/existing").read_bytes() == b"old"
