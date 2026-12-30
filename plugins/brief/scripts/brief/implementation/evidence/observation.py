"""Host-neutral interpretation of completed tool observations; never executes tools again."""

from __future__ import annotations

import asyncio
import json
import os
import re
from contextlib import suppress
from dataclasses import dataclass, field, replace
from pathlib import Path

from .actions import (
    ActionFacts,
    classify_shell,
    contains_test_attempt,
    extract_files,
    inspect_action,
    is_test_attempt,
    is_test_command,
    pipefail_test_stage,
    printed_test_status,
    split_trailing_check,
    test_runner_stages,
    unwrap_subshell,
    write_destinations,
)
from .models import EvidenceKind, evidence_excerpt

_MAX_RAW_CAPTURE_CHARS = 4000


@dataclass(frozen=True, slots=True)
class ToolObservation:
    tool_name: str
    tool_kind: str
    arguments: dict = field(default_factory=dict)
    result: str = ""
    failed: bool = False
    exit_code: int | None = None
    working_dir: str = ""
    phase: str = ""
    invocation_id: str = ""
    tool_call_id: str = ""
    action_input: str = ""
    step: int = 0
    shell_pipefail: bool = False
    change_only: bool = False


async def record_observation(tracker, observation: ToolObservation):
    """Keep an edit and the following check distinct, even when they share a tool call."""
    args = observation.arguments
    key = next((name for name in ("cmd", "command", "script") if isinstance(args.get(name), str)), "")
    if observation.tool_kind == "shell" and key:
        args = {**args, key: unwrap_subshell(args[key])}
        observation = replace(observation, arguments=args)
        errored = observation.failed or observation.exit_code not in (None, 0)
        split = split_trailing_check(
            args[key], succeeded=not errored and observation.exit_code == 0, working_dir=observation.working_dir
        )
        if split:
            edit = replace(
                observation,
                arguments={**args, key: split.edit},
                result="",
                failed=False,
                exit_code=None,
                action_input="",
            )
            items = await _record(tracker, edit, possible_edit=not split.edit_confirmed)
            if observation.change_only:
                if errored:
                    # The failure belongs to the whole invocation. Keep no unavailable text.
                    return await _record(tracker, replace(observation, result=""), uncertain_check=True)
                return items
            if not split.check_status_known:
                return await _record(tracker, observation, uncertain_check=True)
            cwd = observation.working_dir
            if split.check_directory:
                cwd = str(Path(cwd) / split.check_directory)
            observation = replace(observation, arguments={**args, key: split.check}, action_input="", working_dir=cwd)
            # Keep possible writes local to this invocation. A green check of
            # its own fixture is not independent repository evidence.
            return await _record(tracker, observation, possible_sources=frozenset(write_destinations(split.edit)))
        if observation.change_only:
            if errored or classify_shell(args[key], working_dir=observation.working_dir) != "change":
                return tracker.snapshot()
        elif (printed := printed_test_status(args[key], observation.result)) and classify_shell(args[key]) not in {
            "change",
            "environment",
        }:
            # The command printed its test runs' own status: record those runs with that status.
            observation = replace(
                observation, arguments={**args, key: printed[0]}, exit_code=printed[1], failed=False, action_input=""
            )
    return await _record(tracker, observation)


def _recorded_spelling(tracker, facts: ActionFacts, cwd: str) -> ActionFacts:
    """Reconcile a case variant only if the volume confirms it is the same file."""
    if not cwd or not facts.files:
        return facts
    by_case = {os.path.normpath(os.path.join(cwd, path)).casefold(): path for path in facts.files}
    aliases = {}
    for item in reversed(tracker.snapshot()):
        for name in item.files:
            previous = os.path.normpath(os.path.join(item.working_dir, name))
            path = by_case.get(previous.casefold())
            if not path or path in aliases or previous == os.path.normpath(os.path.join(cwd, path)):
                continue
            with suppress(OSError, ValueError):
                if os.path.samefile(previous, os.path.join(cwd, path)):
                    aliases[path] = previous if os.path.isabs(path) else os.path.relpath(previous, cwd)
    if not aliases:
        return facts
    return replace(
        facts,
        files=tuple(aliases.get(path, path) for path in facts.files),
        creation_candidates=tuple(aliases.get(path, path) for path in facts.creation_candidates),
        deleted_files=tuple(aliases.get(path, path) for path in facts.deleted_files),
    )


async def _record(
    tracker,
    observation: ToolObservation,
    *,
    possible_edit: bool = False,
    uncertain_check: bool = False,
    possible_sources: frozenset[str] = frozenset(),
):
    args = observation.arguments
    tool_name, tool_kind = observation.tool_name, observation.tool_kind
    result, exit_code = observation.result, observation.exit_code
    errored = observation.failed or exit_code not in (None, 0)
    target = _target(args)
    command = _command(args) if tool_kind == "shell" else ""
    created_paths = tracker.created_paths() | possible_sources
    modified_paths = tracker.changed_paths()
    test_attempt = bool(command) and is_test_attempt(command)
    if test_attempt and observation.working_dir and not uncertain_check:
        # A test file written by a program (python -c, a script) never
        # reaches the tracker; git still sees it as untracked or modified.
        modified_paths |= await _git_dirty_paths(observation.working_dir)
    proven_stage = pipefail_test_stage(command) if observation.shell_pipefail and exit_code == 0 and not errored else ""
    paths = {"created_paths": created_paths, "modified_paths": modified_paths, "working_dir": observation.working_dir}
    shell_class = classify_shell(command, **paths) if tool_kind == "shell" else ""
    if proven_stage and shell_class == "other":
        shell_class = classify_shell(proven_stage, **paths)
    kind = _classify(tool_kind, shell_class, errored=errored)
    unverified_test_attempt = bool(
        command and not proven_stage and not is_test_command(command) and contains_test_attempt(command)
    )
    if uncertain_check or (unverified_test_attempt and shell_class != "change"):
        # The exit code describes the shell. It cannot establish a stage's success.
        shell_class = "other"
        kind = "test" if contains_test_attempt(command) else "observation"
        if errored:
            kind = "error"
    facts = (
        ActionFacts()
        if uncertain_check
        else inspect_action(
            tool_name,
            tool_kind,
            args,
            result,
            succeeded=not errored,
            **paths,
        )
    )
    if kind == "change":
        facts = _recorded_spelling(tracker, facts, observation.working_dir)
    runner_sources = ()
    if command and kind == "test" and shell_class in {"test", "new_test"} and exit_code == 0:
        if proven_stage:
            facts = replace(facts, files=extract_files(proven_stage))
        stages = test_runner_stages(proven_stage or command)
        if len(stages) > 1:
            runner_sources = tuple(
                f"{index}. {classify_shell(stage, **paths)}: {evidence_excerpt(stage, 180)}"
                for index, stage in enumerate(stages[:16], 1)
            )
    summary = _summary(tool_name, kind, target, facts.files, shell_class=shell_class)
    if possible_edit:
        summary = f"possible write; individual command status unknown: {target}"
        facts = replace(facts, creation_candidates=(), deleted_files=())
    elif uncertain_check:
        summary = f"compound command; check execution and status not established: {target}"
    elif unverified_test_attempt and shell_class == "other":
        summary = f"test attempt; test success not established by command status: {target}"
    items = await tracker.record(
        kind=kind,
        outcome="unknown" if possible_edit else "error" if errored else "ok",
        tool_name=tool_name,
        tool_kind=tool_kind,
        action_class=shell_class,
        exit_code=exit_code,
        working_dir=observation.working_dir,
        phase=observation.phase,
        invocation_id=observation.invocation_id,
        tool_call_id=observation.tool_call_id,
        edited_test=_edited_assertion(args) if kind == "change" and tool_name == "edit_file" else "",
        added_test_case=kind == "change" and tool_name == "edit_file" and _added_case(args),
        action_input=observation.action_input
        or (command if tool_kind == "shell" else json.dumps(args, ensure_ascii=False, default=str)),
        step=observation.step,
        target=target,
        summary=summary,
        excerpt=evidence_excerpt(result),
        files=facts.files,
        read_range=facts.read_range,
        read_full=facts.read_full,
        opaque_write=facts.opaque_write,
        creation_candidates=facts.creation_candidates,
        deleted_files=facts.deleted_files,
        raw_result=result,
        runner_sources=runner_sources,
    )
    return items


def _edited_assertion(args: dict) -> str:
    """Only a single literal expectation changed inside a named test. Unknown edits stay broad."""
    before, after = args.get("old_string"), args.get("new_string")
    if args.get("replace_all") or not isinstance(before, str) or not isinstance(after, str):
        return ""
    old, new = before.strip().splitlines(), after.strip().splitlines()
    if len(old) < 3 or len(old) != len(new):
        return ""
    title = re.fullmatch(r"""(?:it|test)\(\s*['"]([^'"\n]{1,120})['"],\s*(?:async\s*)?\(\)\s*=>\s*\{""", old[0])
    changes = [(i, x, y) for i, (x, y) in enumerate(zip(old, new, strict=True)) if x != y]
    if not title or len(changes) != 1:
        return ""
    index, left, right = changes[0]
    literal = r"(\s*expect\([\w.]+\)\.toBe\()(?:true|false|null|\d+)(\);?)"
    match = re.fullmatch(literal, left)
    other = re.fullmatch(literal, right)
    if not match or not other or match.groups() != other.groups():
        return ""
    depth = 1
    for line in old[1:index]:
        if re.search(r"\b(?:it|test|describe|beforeEach|afterEach|beforeAll|afterAll)\s*\(|[\x60]|/\*|\*/", line):
            return ""
        for ch in line:
            depth += (ch == "{") - (ch == "}")
            if depth < 1:
                return ""
    return title[1] if depth == 1 else ""


def _added_case(args: dict) -> bool:
    """Recognize one extra standalone Jest case before the input is truncated for storage."""
    before, after = args.get("old_string"), args.get("new_string")
    if not isinstance(before, str) or not isinstance(after, str) or not before.strip() or args.get("replace_all"):
        return False
    header = r"""(?:it|test)\(\s*['"][^'"\n]+['"],\s*(?:async\s*)?\(\)\s*=>\s*\{"""
    if not re.fullmatch(header, before.strip()) or not after.endswith(before):
        return False
    extra = after[: -len(before)].strip()
    lines = extra.splitlines()
    if len(lines) < 3 or not re.fullmatch(header, lines[0]) or lines[-1].strip() not in {"})", "});"}:
        return False
    # Reject edits that close the new callback early, include other cases or install shared hooks.
    depth = 1
    for line in lines[1:-1]:
        if re.search(r"\b(?:it|test|describe|beforeEach|beforeAll|afterEach|afterAll|jest\.mock)\s*\(", line):
            return False
        for char in line:
            depth += (char == "{") - (char == "}")
            if depth < 1:
                return False
    return depth == 1


async def _git_dirty_paths(cwd: str) -> frozenset[str]:
    """Paths git reports as modified or untracked: everything written by any means."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "git",
            "status",
            "--porcelain",
            "--untracked-files=all",
            cwd=cwd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
        finally:
            if proc.returncode is None:
                with suppress(ProcessLookupError):
                    proc.kill()
                # A descendant may still own the pipe even after Git exits.
                with suppress(TimeoutError):
                    await asyncio.wait_for(proc.communicate(), timeout=0.25)
    except OSError, TimeoutError:
        return frozenset()
    return frozenset(
        line[3:].split(" -> ")[-1].strip().strip('"')
        for line in out.decode(errors="replace").splitlines()
        if len(line) > 3
    )


def _classify(
    tool_kind: str,
    shell_class: str,
    *,
    errored: bool,
) -> EvidenceKind:
    if errored:
        return "error"
    if shell_class in {"test", "new_test", "self_script"}:
        return "test"
    if tool_kind == "filesystem.write" or shell_class == "change":
        return "change"
    return "observation"


def _target(args: dict[str, object]) -> str:
    for key in ("path", "file_path", "query", "pattern", "glob"):
        value = args.get(key)
        if isinstance(value, str) and value.strip():
            return _compact(value)
    return _compact(_command(args))


def _command(args: dict[str, object]) -> str:
    for key in ("cmd", "command", "script"):
        value = args.get(key)
        if isinstance(value, str):
            return value
    return ""


def _summary(
    tool_name: str,
    kind: EvidenceKind,
    target: str,
    files: tuple[str, ...],
    *,
    shell_class: str,
) -> str:
    subject = files[0] if len(files) == 1 else target
    if kind == "observation" and tool_name == "read_file" and subject:
        return f"read {subject}"
    if kind == "test":
        if shell_class == "self_script":
            return f"self-script: {target}" if target else f"self-script: {tool_name}"
        if shell_class == "new_test":
            return f"new-test: {target}" if target else f"new-test: {tool_name}"
        return f"ran tests: {target}" if target else f"{tool_name} ran tests"
    if kind == "change" and subject:
        return f"changed {subject}"
    if kind == "error":
        return f"{tool_name} failed"
    return f"{tool_name} observed"


def _compact(text: str) -> str:
    return " ".join(text[:_MAX_RAW_CAPTURE_CHARS].split())
