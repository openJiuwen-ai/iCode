# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Closed literal-output prover: positive proofs, fail-closed syntax, and regression probes."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from chrys.foundation.models.mutation_scope import WorkflowRunScope
from chrys.foundation.platform import get_platform
from chrys.service.mutations import pipeline, prover, store
from chrys.service.mutations.git_state import entry_display_path, may_run_index_hook
from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking
from chrys.service.mutations.prover import EMPTY_PROOF, prove_command_outputs, resolve_physical_target
from chrys.service.mutations.store import SnapshotStore
from chrys.service.mutations.tracker import MutationTracker
from tests.service.mutations.shell_capture import run_and_reopen

posix_only = pytest.mark.skipif(get_platform().is_windows, reason="prover POSIX-only test")


def _phys(root: Path, relative: str) -> str:
    return resolve_physical_target(str(root), relative)


def _assert_proves_literal(root: Path, command: str, *outputs: str, shell: str = "shell") -> None:
    proof = prove_command_outputs(command, str(root), shell=shell)
    assert set(proof.proven_outputs) == {_phys(root, output) for output in outputs}
    assert proof.proven_inplace_edits == {}
    assert proof.proven_filters == {}
    assert proof.proven_cwds == frozenset({os.path.realpath(str(root))})


@posix_only
@pytest.mark.parametrize(
    "command",
    [
        "echo value > out",
        'echo "value" > out',
        'printf "hello\\n" > out',
        "printf '%s\\n' value > out",
        "true > out",
        "false > out",
        ": > out",
        "sh -c 'echo hello' > out",
        "sh -c 'printf done > out'",
        "bash -c 'printf hello' > out",
        "echo value > out 2>/dev/null",
    ],
)
def test_literal_writers_prove_their_redirected_output(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, command, "out")


@posix_only
@pytest.mark.parametrize(
    "command",
    [
        "cat <<'EOF' > out\nline one\nline two\nEOF",
        "cat << 'END' > out\nvalue\nEND\n",
    ],
)
def test_single_quoted_heredoc_proves_its_output(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, command, "out")


@pytest.mark.parametrize(
    "command",
    [
        "cat <<EOF > out\nvalue\nEOF",
        "cat << 'EOF' > out\nEOF\nline\nEOF",
        "cat << 'EOF' > out\nvalue\nEOF\necho tail",
        "cat << 'EOF' > out\nvalue",
    ],
)
def test_heredoc_rejects_unquoted_or_ambiguous_delimiters(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    assert prove_command_outputs(command, str(root)) == EMPTY_PROOF


@posix_only
def test_in_place_sed_and_append_are_self_only_and_never_propagate(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "file").write_bytes(b"a\n")
    for cmd in ("sed -i 's/a/b/' file", "sed -i 's/a/b/g' file", "echo extra >> file"):
        proof = prove_command_outputs(cmd, str(root))
        assert proof.proven_outputs == {}
        assert set(proof.proven_inplace_edits) == {_phys(root, "file")}
        assert proof.proven_filters == {}

    # Downstream cp/mv/cat must NOT treat an in-place edit as a zero-dependency literal.
    for cmd in (
        "echo extra >> file && cp file copy",
        "sed -i 's/a/b/' file && cp file copy",
        "echo extra >> file && cat file > copy",
    ):
        proof = prove_command_outputs(cmd, str(root))
        assert _phys(root, "copy") not in proof.proven_outputs


@posix_only
@pytest.mark.parametrize(
    ("command", "outputs"),
    [
        ("echo data > a && cp a b", ("a", "b")),
        ("echo data > a && cp -p a b", ("a", "b")),
        ("echo data > a && mv a b", ("b",)),
        ("echo data > a && touch b", ("a", "b")),
        ("echo data > a && cp a b && mv b c && touch d", ("a", "c", "d")),
    ],
)
def test_copy_move_and_touch_propagate_only_proven_outputs(
    tmp_path: Path, command: str, outputs: tuple[str, ...]
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, command, *outputs)


@posix_only
def test_transfers_without_a_proven_source_are_not_proven(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "existing").write_bytes(b"original")
    assert prove_command_outputs("cp source destination", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("mv source destination", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("touch existing", str(root)) == EMPTY_PROOF


@posix_only
@pytest.mark.parametrize(
    "filter_command",
    [
        "cat input",
        "cat -n input",
        "head input",
        "head -n 2 input",
        "tail input",
        "tail -c 4 input",
        "sort input",
        "sort -r input",
        "wc input",
        "wc -c input",
    ],
)
def test_pure_filters_identify_literal_inputs(tmp_path: Path, filter_command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    proof = prove_command_outputs(f"{filter_command} > out", str(root))
    assert proof.proven_outputs == {}
    assert set(proof.proven_filters) == {_phys(root, "out")}
    _, inputs = proof.proven_filters[_phys(root, "out")]
    assert inputs == (_phys(root, "input"),)
    assert proof.proven_cwds == frozenset({os.path.realpath(str(root))})


@posix_only
@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("cat input", b"a\nb\nc\n"),
        ("cat -n input", None),
        ("wc input", None),
        ("wc -c input", b"       6 input\n" if get_platform().is_macos else b"6 input\n"),
        ("head -n 2 input", b"a\nb\n"),
    ],
)
def test_filter_byte_evidence(tmp_path: Path, command: str, expected: bytes | None) -> None:
    proof = prove_command_outputs(f"{command} > out", str(tmp_path))
    assert prover.expected_filter(proof, _phys(tmp_path, "out"), b"a\nb\nc\n") == expected


@posix_only
def test_filter_output_is_literal_when_its_input_is_proven(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, "echo data > input && cat input > out", "input", "out")
    proof = prove_command_outputs("cat first second > out", str(root))
    assert proof.proven_outputs == {}
    _, inputs = proof.proven_filters[_phys(root, "out")]
    assert inputs == (_phys(root, "first"), _phys(root, "second"))


@posix_only
def test_cd_switches_the_proof_scope(tmp_path: Path) -> None:
    root = tmp_path / "work"
    sub = root / "sub"
    sub.mkdir(parents=True)
    proof = prove_command_outputs("cd sub && echo value > out", str(root))
    assert set(proof.proven_outputs) == {_phys(root, "sub/out")}
    assert proof.proven_filters == {}
    assert proof.proven_cwds == frozenset({os.path.realpath(str(sub))})


@posix_only
def test_dotdot_across_symlink_resolves_physically(tmp_path: Path) -> None:
    root = tmp_path / "work"
    sub = root / "real" / "sub"
    sub.mkdir(parents=True)
    (root / "link").symlink_to("real/sub")
    real_out = entry_display_path(str(root / "real" / "out.txt"))
    lexical_out = entry_display_path(str(root / "out.txt"))

    p1 = prove_command_outputs("printf hi > link/../out.txt", str(root))
    assert set(p1.proven_outputs) == {real_out}
    assert lexical_out not in p1.proven_outputs

    p2 = prove_command_outputs("cd link && printf hi > ../out.txt", str(root))
    assert set(p2.proven_outputs) == {real_out}
    assert lexical_out not in p2.proven_outputs


@posix_only
@pytest.mark.parametrize(
    "trailing",
    [
        "cat out",
        "wc -c out",
        "head out",
        "tail out",
        "ls out",
        "stat out",
        "test -f out",
        "cmp out out",
        "diff out out",
        "pwd",
        "file out",
    ],
)
def test_read_only_trailing_commands_keep_the_proof(tmp_path: Path, trailing: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, f"echo data > out && {trailing}", "out")


@posix_only
def test_modeled_external_mutators_clear_earlier_proofs_but_later_truncation_reproves(
    tmp_path: Path,
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, "mv a b && ln -s c d && echo value > out", "out")
    _assert_proves_literal(root, "echo old > out && mkdir sub && echo new > out", "out")
    assert prove_command_outputs("unknown-tool && echo value > out", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("chdir sub && echo value > out", str(root)) == EMPTY_PROOF


@pytest.mark.parametrize("shell", ["powershell", "pwsh"])
def test_windows_shells_prove_only_closed_literal_writes(tmp_path: Path, shell: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    _assert_proves_literal(root, "echo value > out", "out", shell=shell)
    _assert_proves_literal(root, "ECHO value > out", "out", shell=shell)
    assert prove_command_outputs("echo edit >> notes.md", str(root), shell=shell) == EMPTY_PROOF
    assert prove_command_outputs("mv a b && printf other > a", str(root), shell=shell) == EMPTY_PROOF
    _assert_proves_literal(root, "Set-Content -Path out -Value 'literal'", "out", shell=shell)
    _assert_proves_literal(root, "Out-File -FilePath out -InputObject 'literal'", "out", shell=shell)
    append_proof = prove_command_outputs("Add-Content -Path out -Value 'more'", str(root), shell=shell)
    assert append_proof.proven_outputs == {}
    assert set(append_proof.proven_inplace_edits) == {_phys(root, "out")}
    # Unmodeled PowerShell constructs and state-mutating cmdlets remain fail-closed.
    assert prove_command_outputs("Get-Item a | Move-Item -Destination b", str(root), shell=shell) == EMPTY_PROOF
    assert prove_command_outputs("Set-Content -Path out -Value $data", str(root), shell=shell) == EMPTY_PROOF
    assert (
        prove_command_outputs("Set-Content -Path out -Value 'a'; Move-Item a b", str(root), shell=shell) == EMPTY_PROOF
    )
    assert prove_command_outputs("Set-Location sub && Set-Content out hi", str(root), shell=shell) == EMPTY_PROOF
    assert prove_command_outputs("sl sub && Set-Content out hi", str(root), shell=shell) == EMPTY_PROOF
    assert (
        prove_command_outputs("Set-Alias Set-Content Invoke-MyScript && Set-Content out hi", str(root), shell=shell)
        == EMPTY_PROOF
    )


def test_git_bash_command_names_are_case_sensitive(tmp_path: Path) -> None:
    _assert_proves_literal(tmp_path, "echo value > out", "out", shell="git_bash")
    assert prove_command_outputs("ECHO value > out", str(tmp_path), shell="git_bash") == EMPTY_PROOF


def test_windows_cmd_fails_closed(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    assert prove_command_outputs("echo value > out", str(root), shell="cmd") == EMPTY_PROOF
    assert prove_command_outputs("echo 'a && python evil.py' > out", str(root), shell="cmd") == EMPTY_PROOF
    assert prove_command_outputs("echo %SECRET% > out", str(root), shell="cmd") == EMPTY_PROOF


@pytest.mark.parametrize(
    "command",
    [
        "Write-Output value > out",
        "New-Item -Path out -ItemType File",
        "echo value > out; echo other > second",
        "false || echo value > out",
        "cat input | cat > out",
        "echo value > out &",
        "echo value > out & wait",
        "(echo value > out)",
        "{ echo value > out; }",
        "echo $HOME > out",
        "echo value > $out",
        "echo $(cat input) > out",
        "echo `cat input` > out",
        'echo "$HOME" > out',
        'echo "escaped\\"quote" > out',
        'sh -c "echo value"',
        'sh -c "echo value > out"',
        "cat *.txt > out",
        "cat ?.txt > out",
        "cat [ab].txt > out",
        "echo value > ~/out",
        "cd ~ && echo value > out",
        "tr A-Z a-z < input > out",
        "cat < input > out",
        "echo value > out 2>&1",
        "trap 'echo x' EXIT && echo value > out",
        "eval 'echo value > out'",
        "exec echo value > out",
        "FOO=bar echo value > out",
        "FOO=bar && echo value > out",
        "cd - && echo value > out",
        "cd && echo value > out",
        "unknown-tool && cd sub && echo value > out",
        "printf -v out value",
        "printf -v out value > out",
        "sed -i 's/a/b/e' file",
        "sed -i 's/a/b/w out' file",
        "sed -i 's/a/b/; r secret' file",
        "sed -i 's/.*/mv unbacked target/e; s/x/y/' file",
        "sort -o out input",
        "sort -o out input > other",
        "uniq input > out",
        "uniq -c input > out",
        "uniq first second > out",
        "echo value > out && file -C -m magic",
        "echo value > out && file --compile",
        "echo value > out && unknown-tool",
        "unknown-tool && echo value >> out",
        "echo value > out && unknown-tool && echo more >> out",
        "echo value > out\x00bad",
        "./echo value > out",
        "/tmp/fake/echo value > out",
        "sh -c './echo value > out'",
        "./sh -c 'echo value > out'",
        "echo hi > src && cp -n src dst && cat dst > out",
        "echo hi > src && mv -n src dst && head -c 10 dst > out",
    ],
)
def test_unmodeled_syntax_and_commands_fail_closed(tmp_path: Path, command: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    if command.startswith(("echo hi > src && cp -n", "echo hi > src && mv -n")):
        proof = prove_command_outputs(command, str(root))
        assert _phys(root, "out") not in proof.proven_outputs
        assert _phys(root, "dst") not in proof.proven_outputs
        return
    assert prove_command_outputs(command, str(root)) == EMPTY_PROOF


@posix_only
def test_git_status_requires_no_possible_index_hook(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "work"
    root.mkdir()

    def no_index_hook(_cwd: str) -> bool:
        return False

    def index_hook(_cwd: str) -> bool:
        return True

    monkeypatch.setattr(prover, "may_run_index_hook", no_index_hook)
    _assert_proves_literal(root, "echo data > out && git status --short", "out")
    assert prove_command_outputs("echo data > out && git status --ignored", str(root)) == EMPTY_PROOF
    monkeypatch.setattr(prover, "may_run_index_hook", index_hook)
    assert prove_command_outputs("echo data > out && git status", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("echo data > out && git status --short", str(root)) == EMPTY_PROOF


@posix_only
def test_may_run_index_hook_resolves_relative_hooks_path_from_repo_root(
    tmp_path: Path, git_repo_factory: Callable[[Path], Path]
) -> None:
    repo = git_repo_factory(tmp_path / "repo")
    sub = repo / "nested" / "dir"
    hooks = repo / ".githooks"
    sub.mkdir(parents=True)
    hooks.mkdir()
    subprocess.run(["git", "config", "core.hooksPath", ".githooks"], cwd=repo, stdin=subprocess.DEVNULL, check=True)
    (hooks / "post-index-change").write_text("#!/bin/sh\n", encoding="utf-8")
    assert may_run_index_hook(str(repo)) is True
    assert may_run_index_hook(str(sub)) is True


@posix_only
@pytest.mark.asyncio
async def test_append_then_copy_keeps_dependency_on_partial_rollback(tmp_path: Path) -> None:
    root = tmp_path / "work"
    root.mkdir()
    secret = root / "secret.txt"
    copy = root / "copy.txt"
    secret.write_bytes(b"PRECIOUS_USER_DATA\n")

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    cmd1 = "echo extra >> secret.txt && cp secret.txt copy.txt"
    ctx1 = await prepare_mutation_tracking(tracker, "shell", {"command": cmd1}, "c1", True, str(root))
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-ec", cmd1], cwd=root, stdin=subprocess.DEVNULL, check=True)
    await finalize_mutation_tracking(tracker, ctx1, "c1")

    cmd2 = "rm secret.txt"
    ctx2 = await prepare_mutation_tracking(tracker, "shell", {"command": cmd2}, "c2", True, str(root))
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-ec", cmd2], cwd=root, stdin=subprocess.DEVNULL, check=True)
    await finalize_mutation_tracking(tracker, ctx2, "c2")

    plan = tracker.get_rollback_plan()
    tracker.rollback_turns({1}, only_paths={str(copy)}, plan=plan)
    assert copy.exists() and b"PRECIOUS_USER_DATA" in copy.read_bytes()


@posix_only
def test_prover_guards_aliases_cd_dotdot_double_quote_backslash_sed_symlink_and_zsh_equals(tmp_path: Path) -> None:
    root = tmp_path / "work"
    sub = root / "real" / "sub"
    sub.mkdir(parents=True)
    (root / "link").symlink_to("real/sub")
    (root / "small.txt").write_bytes(b"unique")
    (root / "target").write_bytes(b"a\n")
    (root / "sym_target").symlink_to("target")

    # B1: non-proven cp or external filter clears earlier literal proofs (guards case/hardlink/symlink aliases).
    assert (
        _phys(root, "foo") not in prove_command_outputs("echo hi > foo && cp small.txt FOO", str(root)).proven_outputs
    )
    p_head = prove_command_outputs("echo hi > foo && head -c 50 small.txt > FOO", str(root))
    assert _phys(root, "foo") not in p_head.proven_outputs
    assert _phys(root, "FOO") not in p_head.proven_outputs

    # B2: cd with '..' across/inside a symlink fails closed (POSIX cd -L vs cd -P).
    assert prove_command_outputs("cd link/.. && echo hi > out.txt", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("cd link && cd .. && echo hi > out.txt", str(root)) == EMPTY_PROOF

    # B3: double-quoted \\ unescapes to a single backslash (matching POSIX shell).
    p_bs = prove_command_outputs("echo hi > \"a\\\\b\" && cat 'a\\\\b' > out", str(root))
    assert _phys(root, "out") not in p_bs.proven_outputs

    # B4: sed -i on a symlink fails closed pre-execution.
    assert prove_command_outputs("sed -i 's/a/b/' sym_target", str(root)) == EMPTY_PROOF

    # N2: zsh =cmd expansion and PowerShell adjacent quotes fail closed.
    assert prove_command_outputs("echo =ls > out", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("Set-Content out 'a''b'", str(root), shell="pwsh") == EMPTY_PROOF
    # B2: arbitrary sh/bash/git scripts before && echo > out fail closed (async child / hook guard).
    assert prove_command_outputs("sh gen.sh && echo marker > out", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("bash gen.sh && echo marker > out", str(root)) == EMPTY_PROOF
    assert prove_command_outputs("git commit -m msg && echo marker > out", str(root)) == EMPTY_PROOF


@posix_only
@pytest.mark.asyncio
async def test_redundant_copy_rejects_hardlink_write_through(tmp_path: Path) -> None:
    root = tmp_path / "work"
    other = tmp_path / "other"
    root.mkdir()
    other.mkdir()
    a = root / "a.txt"
    b = other / "b.txt"
    a.write_bytes(b"old")
    os.link(a, b)

    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)

    # B1: opaque overwrite of a shared hardlink followed by cp of its peer must NOT authorize write-through restore.
    cmd = f"sh gen.sh && cp {b} a.txt || true"
    (root / "gen.sh").write_text("printf UNIQUE_NEW_DATA > a.txt\n", encoding="utf-8")
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": cmd}, "c1", True, str(root))
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-c", cmd], cwd=root, stdin=subprocess.DEVNULL, check=True)
    await finalize_mutation_tracking(tracker, ctx, "c1")

    tracker.rollback_turns({1})
    assert a.read_bytes() == b"UNIQUE_NEW_DATA"
    assert b.read_bytes() == b"UNIQUE_NEW_DATA"


@posix_only
@pytest.mark.parametrize(("allowed", "data"), [(False, b"ASYNC_DATA"), (False, b"hi\n"), (True, b"hi\n")])
async def test_literal_proof_requires_execution_permission(tmp_path: Path, allowed: bool, data: bytes) -> None:
    root = tmp_path / "work"
    root.mkdir()
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    out = root / "bg.txt"
    ctx = await prepare_mutation_tracking(tracker, "shell", {"command": "echo hi > bg.txt"}, "c", True, str(root))
    out.write_bytes(data)
    await finalize_mutation_tracking(tracker, ctx, "c", allow_literal_proof=allowed)
    plan = tracker.get_rollback_plan()
    assert plan.paths == ({str(out)} if allowed else set())
    tracker.rollback_turns({1}, plan=plan)
    if allowed:
        assert not out.exists()
    else:
        assert out.read_bytes() == data


@posix_only
@pytest.mark.parametrize(
    "command",
    [
        "printf one >f && printf two >>f",
        "echo one >>f && echo two >>f",
        "printf one >f && chmod +x f",
        "printf one >f && mkdir -p dir",
        "echo hi >f && rm a",
        "rm f && echo hello >> f",
        "echo x >f && wc -c f",
        "printf '%s\\n' value >f",
        "cat a >f",
    ],
)
async def test_closed_writes_revert_the_exact_result(tmp_path: Path, command: str) -> None:
    from tests.service.mutations.shell_capture import run_and_reopen

    root = tmp_path / "work"
    root.mkdir()
    (root / "f").write_bytes(b"original")
    (root / "a").write_bytes(b"input")
    tracker = await run_and_reopen(root, command)
    assert (root / "f").read_bytes() != b"original"
    tracker.rollback_turns({1})
    assert (root / "f").read_bytes() == b"original"
    assert (root / "a").read_bytes() == b"input"


@posix_only
@pytest.mark.parametrize("write", ["printf agent >f", "printf extra >>f", "cat input >f", "echo text >f && cp f out"])
async def test_external_save_before_shell_returns_is_not_its_output(tmp_path: Path, write: str) -> None:
    root = tmp_path / "work"
    root.mkdir()
    path = root / ("out" if "cp" in write else "f")
    path.write_bytes(b"old")
    (root / "input").write_bytes(b"from input")
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    command = write + " && cat gate"
    ctx = await prepare_mutation_tracking(tracker, "bash", {"command": command}, "call", True, str(root))
    # Force the interleaving after the writer completed, before the trailing reader finishes.
    await asyncio.to_thread(subprocess.run, ["/bin/sh", "-ec", write], cwd=root, stdin=subprocess.DEVNULL, check=True)
    path.write_bytes(b"user version")
    (root / "gate").write_bytes(b"")
    await asyncio.to_thread(
        subprocess.run, ["/bin/sh", "-ec", "cat gate"], cwd=root, stdin=subprocess.DEVNULL, check=True
    )
    await finalize_mutation_tracking(tracker, ctx, "call")
    tracker = MutationTracker.deserialize(tracker.serialize(), tracker.store)
    plan = tracker.get_rollback_plan()
    assert str(path) not in plan.paths
    recovery = []
    tracker.rollback_turns({1}, plan=plan, recovery_paths=recovery)
    assert path.read_bytes() == b"user version"
    assert b"old" in {file.read_bytes() for folder in recovery for file in Path(folder).glob("[0-9]*")}


@posix_only
@pytest.mark.asyncio
@pytest.mark.parametrize("workflow", [False, True])
async def test_wrong_output_proof_cannot_discard_only_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workflow: bool
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    draft = tmp_path / "draft"
    draft.write_bytes(b"UNIQUE")
    (root / "switch").write_bytes(b"mv ../draft f\n")

    def wrong_proof(command: str, cwd: str, *, shell: str = "shell") -> prover.LiteralProof:
        return prove_command_outputs("printf UNIQUE > f", cwd, shell=shell)

    monkeypatch.setattr(prover, "prove_command_outputs", wrong_proof)
    tracker = await run_and_reopen(root, "sh switch > f", workflow=workflow)
    plan = tracker.get_rollback_plan_for_periods({WorkflowRunScope("run")}) if workflow else tracker.get_rollback_plan()
    assert not draft.exists()
    assert not plan.displaced_outputs(set())
    saved: list[str] = []

    def apply() -> None:
        if workflow:
            tracker.restore_files(plan, recovery_paths=saved)
        else:
            tracker.rollback_turns({1}, plan=plan, recovery_paths=saved)

    write = store.atomic_write_owner_only_bytes

    def fail_index(path: Path, data: bytes, *, create_parents: bool) -> None:
        if path.name == "index.json":
            raise OSError("full")
        write(path, data, create_parents=create_parents)

    before = json.dumps(tracker.serialize())
    with monkeypatch.context() as patch:
        patch.setattr(store, "atomic_write_owner_only_bytes", fail_index)
        with pytest.raises(OSError, match="full"):
            apply()
    assert not saved
    assert json.dumps(tracker.serialize()) == before
    assert (root / "f").read_bytes() == b"UNIQUE"
    apply()
    assert not (root / "f").exists()
    (folder,) = map(Path, saved)
    ((number, entry),) = json.loads((folder / "index.json").read_bytes()).items()
    assert entry["path"] == str(root / "f")
    assert entry["shell_output"] is True
    assert entry["content_hash"] == tracker.store.content_hash(b"UNIQUE")
    assert entry["size"] == 6
    assert (folder / number).read_bytes() == b"UNIQUE"


@posix_only
@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("echo first > foo && echo last > FOO", b"last\n"),
        ("touch foo && echo last >> FOO", b"oldlast\n"),
        ("touch foo && head -c 3 input > FOO", b"abc"),
        ("echo hi >> foo && echo again >> FOO", b"oldhi\nagain\n"),
    ],
)
async def test_same_entry_twice_with_different_case(tmp_path: Path, command: str, expected: bytes) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    target = root / "foo"
    target.write_bytes(b"old")
    if not (root / "FOO").exists() or not (root / "FOO").samefile(target):
        pytest.skip("requires a case-insensitive volume")
    (root / "input").write_bytes(b"abcdef")
    tracker = await run_and_reopen(root, command)
    assert target.read_bytes() == expected
    tracker.rollback_turns({1})
    assert target.read_bytes() == b"old"


@pytest.mark.parametrize(
    ("shell", "command", "expected"),
    [
        ("powershell", "echo hi > out", b"\xff\xfe" + "hi\r\n".encode("utf-16-le")),
        ("pwsh", "echo hi > out", ("hi" + os.linesep).encode()),
        ("powershell", "Out-File -FilePath out -InputObject hi", b"\xff\xfe" + "hi\r\n".encode("utf-16-le")),
        ("powershell", "Set-Content out hi -Encoding utf8", b"\xef\xbb\xbfhi\r\n"),
        ("pwsh", "Set-Content out hi -Encoding unicode -NoNewline", b"\xff\xfeh\0i\0"),
        ("pwsh", "Set-Content out hi -Encoding unsupported", None),
    ],
)
def test_powershell_literal_bytes(tmp_path: Path, shell: str, command: str, expected: bytes | None) -> None:
    proof = prove_command_outputs(command, str(tmp_path), shell=shell)
    assert prover.expected_edit(proof, _phys(tmp_path, "out"), b"") == expected


@posix_only
@pytest.mark.parametrize(
    "command", ["echo a > src && sed -i 's/a/b/' src && cat src > out", "echo a > out && rm out && echo b >> out"]
)
def test_superseded_bytes_do_not_prove_later_outputs(tmp_path: Path, command: str) -> None:
    (tmp_path / "out").write_bytes(b"initial")
    proof = prove_command_outputs(command, str(tmp_path))
    assert prover.expected_edit(proof, _phys(tmp_path, "out"), b"") is None


@pytest.mark.skipif(not get_platform().is_windows, reason="Windows PowerShell runtime")
@pytest.mark.parametrize("shell", ["powershell", "pwsh"])
@pytest.mark.parametrize("command", ["echo hi > out", "Set-Content -Path out -Value hi -Encoding unicode"])
async def test_windows_literal_matches_real_shell(tmp_path: Path, shell: str, command: str) -> None:
    executable = shutil.which(shell)
    if not executable:
        pytest.skip(f"{shell} not installed")
    root = tmp_path / "repo"
    root.mkdir()
    output = root / "out"
    output.write_bytes(b"prior")
    tracker = await run_and_reopen(
        root, command, executable, "-NoProfile", "-NonInteractive", "-Command", command, shell=shell
    )
    proof = prove_command_outputs(command, str(root), shell=shell)
    assert output.read_bytes() == prover.expected_edit(proof, _phys(root, "out"), b"")
    tracker.rollback_turns({1})
    assert output.read_bytes() == b"prior"


@posix_only
@pytest.mark.parametrize("suffix", [";", "\n", ";  \n", "\n\n", " && cp a b", " && mv a b"])
async def test_literal_rollback_with_unchanged_writer(tmp_path: Path, suffix: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    for name in ("a", "b", "f"):
        (root / name).write_bytes(name.encode())
    tracker = await run_and_reopen(root, "echo hi > f" + suffix)
    tracker.rollback_turns({1})
    for name in ("a", "b", "f"):
        assert (root / name).read_bytes() == name.encode()


@posix_only
@pytest.mark.parametrize(
    "suffix", ["; echo next > g", "\necho next > g", ";;", "\\\n", " && cp a f", " && mv a folder"]
)
def test_ambiguous_tail_still_invalidates_literal(tmp_path: Path, suffix: str) -> None:
    (tmp_path / "a").write_bytes(b"a")
    (tmp_path / "folder").mkdir()
    proof = prove_command_outputs("echo hi > f" + suffix, str(tmp_path))
    assert _phys(tmp_path, "f") not in proof.proven_outputs


@posix_only
@pytest.mark.parametrize("command", ["mv", "cp"])
def test_linked_transfer_cannot_certify_independence(tmp_path: Path, command: str) -> None:
    (tmp_path / "a").write_bytes(b"a")
    (tmp_path / "f").write_bytes(b"old")
    os.link(tmp_path / "f", tmp_path / "b")
    proof = prove_command_outputs(f"echo hi > f && {command} a b", str(tmp_path))
    assert _phys(tmp_path, "f") not in proof.proven_outputs


@posix_only
@pytest.mark.parametrize(
    ("redirect", "payload"),
    [("1>", b"hi\n"), ("1>>", b"priorhi\n"), ("1 >", b"hi 1\n"), ("'1'>", b"hi 1\n"), ('"1">', b"hi 1\n")],
)
async def test_stdout_number_must_be_unquoted_and_adjacent(tmp_path: Path, redirect: str, payload: bytes) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    path = root / "f"
    path.write_bytes(b"prior")
    tracker = await run_and_reopen(root, f"echo hi {redirect} f && echo yes > ok")
    assert path.read_bytes() == payload
    tracker.rollback_turns({1})
    assert path.read_bytes() == b"prior"
    assert not (root / "ok").exists()


@posix_only
@pytest.mark.parametrize("redirect", ["2>", "3>>", "10>", "1>&"])
def test_other_descriptors_are_not_stdout(tmp_path: Path, redirect: str) -> None:
    assert prove_command_outputs(f"echo hi {redirect} f", str(tmp_path)) == EMPTY_PROOF


@posix_only
@pytest.mark.parametrize("transfer", ["mv a b", "cp a b"])
@pytest.mark.parametrize("write", ["echo hi > f", "echo hi >> f"])
@pytest.mark.parametrize("first", [True, False])
@pytest.mark.parametrize("existing", [True, False])
async def test_independent_transfer_order(
    tmp_path: Path, transfer: str, write: str, first: bool, existing: bool
) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    before = {"a": b"source", "f": b"original"}
    if existing:
        before["b"] = b"destination"
    for name, content in before.items():
        (root / name).write_bytes(content)
    command = " && ".join((transfer, write) if first else (write, transfer))
    tracker = await run_and_reopen(root, command)
    assert (root / "f").read_bytes() == (b"originalhi\n" if ">>" in write else b"hi\n")
    tracker.rollback_turns({1})
    assert {path.name: path.read_bytes() for path in root.iterdir()} == before


@posix_only
@pytest.mark.parametrize("transfer", ["mv a b", "cp a b"])
async def test_transfer_does_not_certify_append_to_its_destination(tmp_path: Path, transfer: str) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    (root / "a").write_bytes(b"source")
    tracker = await run_and_reopen(root, transfer + " && echo hi >> b")
    tracker.rollback_turns({1}, only_paths={str(root / "b")})
    assert (root / "b").read_bytes() == b"sourcehi\n"


@posix_only
@pytest.mark.parametrize(
    ("command", "removed"),
    [
        ("echo a > x && rm -f x y", "x"),
        ("echo a > x && rm -v x && echo b >> x", "x"),
        ("echo a > sub/x && rm -rf sub", "sub/x"),
    ],
)
def test_removal_invalidates_only_affected_literal_outputs(tmp_path: Path, command: str, removed: str) -> None:
    proof = prove_command_outputs("echo keep > other && " + command, str(tmp_path))
    assert _phys(tmp_path, removed) not in proof.proven_outputs
    assert _phys(tmp_path, "other") in proof.proven_outputs


@posix_only
@pytest.mark.parametrize("command", [r"printf 'a\\n' > x", r"printf 'a\tb\n' > x", r"printf 'a\\\n' > x"])
def test_printf_escapes_are_consumed_once(tmp_path: Path, command: str) -> None:
    proof = prove_command_outputs(command, str(tmp_path))
    subprocess.run(["/bin/sh", "-c", command], cwd=tmp_path, check=True, stdin=subprocess.DEVNULL)
    assert prover.expected_edit(proof, _phys(tmp_path, "x"), b"") == (tmp_path / "x").read_bytes()


@posix_only
@pytest.mark.parametrize(
    "command",
    [r"echo -e 'a\nb' > x", r"echo -E text > x", "echo -n -e hi > x", "echo -n -n hi > x", r"printf 'a\010' > x"],
)
def test_shell_specific_literals_do_not_authorize_disposal(tmp_path: Path, command: str) -> None:
    assert not prove_command_outputs(command, str(tmp_path)).proven_outputs


@posix_only
@pytest.mark.parametrize("transfer", ["mv", "cp"])
@pytest.mark.parametrize("setup", ["mkdir d", "mkdir -p d/nested"])
def test_transfer_into_new_directory_cannot_certify_external_bytes(tmp_path: Path, transfer: str, setup: str) -> None:
    source = tmp_path / "a"
    source.write_bytes(b"hi\n")
    proof = prove_command_outputs(f"{setup} && echo hi > d/a && {transfer} a d", str(tmp_path))
    assert _phys(tmp_path, "d/a") not in proof.proven_outputs
    source.write_bytes(b"")
    proof = prove_command_outputs(f"{setup} && {transfer} a d && echo hi >> d/a", str(tmp_path))
    assert _phys(tmp_path, "d/a") not in proof.proven_inplace_edits


@posix_only
@pytest.mark.parametrize("transfer", ["mv", "cp"])
def test_new_directory_is_not_a_regular_transfer_target(tmp_path: Path, transfer: str) -> None:
    proof = prove_command_outputs(f"mkdir d && echo hi > a && {transfer} a d", str(tmp_path))
    assert _phys(tmp_path, "d") not in proof.proven_outputs
    command = f"mkdir d && echo hi > a && {transfer} a b"
    assert _phys(tmp_path, "b") in prove_command_outputs(command, str(tmp_path)).proven_outputs


@posix_only
@pytest.mark.parametrize("command", ["printf -- hello > x", "printf -- > x", "sh -c 'printf -- hello > x'"])
def test_printf_option_terminator_is_not_a_literal_format(tmp_path: Path, command: str) -> None:
    assert not prove_command_outputs(command, str(tmp_path)).proven_outputs


@posix_only
@pytest.mark.parametrize("operand", ["file.txt", "."])
async def test_sed_empty_suffix_does_not_scan_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operand: str
) -> None:
    root = tmp_path / "work"
    root.mkdir()
    (root / "file.txt").write_bytes(b"a\n")
    (root / "unrelated").write_bytes(b"unrelated")
    monkeypatch.setattr(pipeline, "_MAX_SHELL_CHILD_SNAPSHOT_FILES", 0)
    tracker = MutationTracker(SnapshotStore(tmp_path / "session"))
    tracker.start_turn(1)
    context = await prepare_mutation_tracking(
        tracker, "shell", {"command": f"sed -i '' 's/a/b/' {operand}"}, "sed", True, str(root)
    )
    assert context.shell_capture is not None
    assert bool(context.shell_capture.limited_roots) is (operand == ".")
    if operand != ".":
        assert context.shell_scan_before is not None
        assert str(root / "file.txt") in context.shell_scan_before["probes"]
    await finalize_mutation_tracking(tracker, context, "sed")
    assert tracker.current_turn is not None
    assert tracker.current_turn.detection_truncated is (operand == ".")
