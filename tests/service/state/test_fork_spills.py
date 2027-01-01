# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Forked tool-result notices must resolve to the fork's own saved output."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

import chrys.service.state._fork_spills as fork_spills
from chrys.foundation.models.history_markers import HistoryMarkerKind, read_last_words_record
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform.files import atomic_write_owner_only_text, secure_open_owner_only_binary
from chrys.foundation.platform.output_capture import CapturedOutput
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.tool_result_metadata import TOOL_RESULT_FACTS_KEY
from chrys.kernel import Content, Message, annotate_message_groups, annotate_token_counts, included_token_count
from chrys.service.context.compaction.exclusions import ExclusionLedger
from chrys.service.context.compaction.scoped import build_scoped_group_timeline
from chrys.service.context.compaction.spill import (
    CATALOG_RELATIVE_PATH,
    SpillQuota,
    catalog_live_records,
    dropped_turn_relative_path,
    reconcile_spill_storage,
    sub_agent_dropped_turn_relative_path,
    write_spill_batch,
)
from chrys.service.context.compaction.summaries import _compact_group
from chrys.service.context.providers.history import CompressedBlock
from chrys.service.mcp.result_limits import truncate_mcp_result
from chrys.service.session.sub_agent_logs import SubAgentSessionLogWriter
from chrys.service.session.sub_agent_transcript import load_persisted_sub_agent_transcript
from chrys.service.state.session_migration import plan_session_migration, run_session_migration
from chrys.service.state.store import JsonFileStateStore
from chrys.service.tools.builtins.filesystem import FilesystemTools
from chrys.service.tools.kinds import tool
from chrys.service.tools.spill import SPILL_NOTICE_PATTERN, bound_process_output, split_spill_notice
from tests.kernel._fakes import _call_response, _result_contents, _stack, _text_response, _user
from tests.service.context.compaction._compaction_helpers import (
    _build_tool_group,
    _make_strategy,
    _turn_marker,
    _wire_view,
)
from tests.support.reminder_calls import request_views
from tests.support.reminder_stack import make_reminder_stack, restore_phase4
from tests.support.symlinks import symlink_or_skip

_OUTPUT = "\n".join("MIDDLE-BLUE" if i == 600 else f"sample line {i}" for i in range(1, 1201))


async def _shell_result(parent: Path, *, kept_only: bool = False, oversized: bool = False) -> tuple[Content, Path]:
    @tool(name="shell", kind="shell")
    async def large() -> str:
        captures = (CapturedOutput(b"a", b"b", 100_000),) if kept_only else ()
        if oversized:
            output = "## Call: shell\n## Additional group content\n" + "\n".join(
                "MIDDLE-BLUE" if i == 3000 else f"sample line {i}" for i in range(1, 6000)
            )
            return await bound_process_output(parent, "shell", output, 8000)
        return await bound_process_output(parent, "shell", _OUTPUT, 600, captures)

    loop, _wire = _stack([_call_response(("c1", "shell", {})), _text_response()])
    response = await loop.get_response([_user()], options={"tools": [large]})
    result = _result_contents(response)[0]
    _, path = split_spill_notice(result.result)
    assert path and "MIDDLE-BLUE" not in result.result
    return result, Path(path)


@pytest.mark.parametrize("keep_parent", [True, False])
async def test_reopen_fork_and_grandchild_read_their_own_spill(tmp_path: Path, keep_parent: bool) -> None:
    store = JsonFileStateStore(tmp_path)
    result, original = await _shell_result(store.session_dir("parent"))
    await store.save_session("parent", {"messages": [Message("tool", [result])]})
    child = store.fork_session("parent")
    if keep_parent:
        atomic_write_owner_only_text(original, "changed after fork")
    else:
        await store.delete_session("parent")
        assert not original.exists()

    grandchild = store.fork_session(child)
    for session_id in (child, grandchild):
        if session_id != child:
            await store.delete_session(child)
        root = store.session_dir(session_id)
        restored = await JsonFileStateStore(tmp_path).load_session(session_id)
        assert restored is not None
        saved = restored["messages"][0].contents[0]
        assert saved.result == saved.items[0].text
        _, path = split_spill_notice(saved.result)
        assert path
        files = FilesystemTools(SessionEnvironment.capture(), session_dir=root)
        assert "600|MIDDLE-BLUE" in files.read_file(path, offset=599, limit=3)
        assert Path(path) == root.resolve() / "tool_results" / original.name
        assert Path(path).read_bytes() == _OUTPUT.encode()
        assert saved.additional_properties[TOOL_RESULT_FACTS_KEY]["spill_name"] == original.name


@pytest.mark.parametrize("kept_only", [False, True])
async def test_fork_relocates_legacy_spills_in_backups_snapshots_and_compressed_history(
    tmp_path: Path, kept_only: bool
) -> None:
    store = JsonFileStateStore(tmp_path)
    parent = store.session_dir("parent")
    result, original = await _shell_result(parent, kept_only=kept_only)
    assert ("Kept output" in result.result) is kept_only
    result.additional_properties[TOOL_RESULT_FACTS_KEY].pop("spill_name", None)
    notice = result.result
    messages = [
        Message("user", [notice]),
        Message("assistant", [notice]),
        Message("tool", [Content.from_function_result("printed", result=notice)]),
        Message("tool", [result]),
    ]
    await store.save_session("parent", {"messages": messages, "compressed_msgs": [CompressedBlock("ctx", messages)]})
    (parent / "snapshots").mkdir()
    (parent / "snapshots" / "turn_1.json").write_bytes((parent / "session.json").read_bytes())

    fork = store.session_dir(store.fork_session("parent"))
    expected = notice.replace(str(original), str(fork.resolve() / "tool_results" / original.name))
    for file in ("session.json", "session.json.bak", "snapshots/turn_1.json"):
        state = json.loads((fork / file).read_text(encoding="utf-8"))["state"]
        for group in (state, state["compressed_msgs"][0]):
            user, assistant, printed, tool_result = (msg["contents"][0] for msg in group["messages"])
            assert user["text"] == assistant["text"] == printed["result"] == notice
            assert tool_result["result"] == tool_result["items"][0]["text"] == expected


@pytest.mark.parametrize("missing", ["file", "file_link", "dir_link"])
async def test_missing_or_linked_spill_is_unavailable_in_fork(tmp_path: Path, missing: str) -> None:
    store = JsonFileStateStore(tmp_path)
    result, original = await _shell_result(store.session_dir("parent"))
    await store.save_session("parent", {"messages": [Message("tool", [result])]})
    if missing == "dir_link":
        other = original.parent.rename(tmp_path / "elsewhere")
        symlink_or_skip(original.parent, other, target_is_directory=True)
    elif missing == "file_link":
        symlink_or_skip(original, original.rename(tmp_path / "elsewhere"))
    else:
        original.unlink()

    state = await store.load_session(store.fork_session("parent"))
    assert state is not None
    saved = state["messages"][0].contents[0]
    assert saved.result == saved.items[0].text
    assert str(original) not in saved.result
    assert "output unavailable" in saved.result


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("storage", ["normal", "two  spaces", "nonbreaking\u00a0space", "legacy  path"])
async def test_fork_relocates_dropped_output_in_model_request_and_archive(
    tmp_path: Path, missing: bool, storage: str
) -> None:
    store = JsonFileStateStore(tmp_path.resolve() / storage)
    root = store.session_dir("parent")
    result, original = await _shell_result(root, oversized=True)
    messages = [Message("user", ["check the log"])]
    for i in range(3):
        messages.extend(_build_tool_group(f"read{i}", "read_file", "step " * 6000))
    messages.extend(
        [
            Message("assistant", [Content.from_function_call("c1", "shell", arguments={})]),
            Message("tool", [result]),
        ]
    )
    quota = SpillQuota()
    stack = make_reminder_stack(
        session_root=root, file_read_available=True, spill_quota=quota, max_context_tokens=32768
    )
    stack.middleware.prepare_turn()
    strategy = _make_strategy(
        max_context_tokens=32768,
        reminder_middleware=stack.middleware,
        last_words=stack.last_words,
        spill_root=root,
        spill_quota=quota,
        spill_session_id="parent",
    )

    async def prepare(full):
        assert await strategy(full)
        return _wire_view({"messages": full})

    await request_views(stack.middleware, messages, prepare=prepare)
    record = read_last_words_record(messages[0].additional_properties)
    assert record and f"[full output: {original}]" in record.text
    if storage.startswith("legacy"):
        folded = " ".join(str(original).split())
        messages[0].additional_properties[HistoryMarkerKind.LAST_WORDS_RECORD_KEY] = replace(
            record, text=record.text.replace(str(original), folded)
        ).to_record()
    messages.extend([Message("assistant", ["done"]), _turn_marker(1)])
    await store.save_session(
        "parent",
        {
            "messages": messages,
            "turn_counter": 1,
            "last_words": stack.last_words.get_last_words(),
            "last_words_manifest": stack.last_words.get_last_words_manifest(),
        },
    )
    if missing:
        original.unlink()
    child = store.fork_session("parent")
    await store.delete_session("parent")
    fork = store.session_dir(child)
    state = await store.load_session(child)
    assert state is not None
    archive = next(row for row in catalog_live_records(fork) if row.tool == "shell")
    path = fork / archive.relative_path
    assert archive.bytes == path.stat().st_size
    assert f"{archive.bytes} bytes" in (path.parent / "manifest.md").read_text(encoding="utf-8")
    quota = SpillQuota()
    reconcile_spill_storage(fork, quota)
    stack = make_reminder_stack(
        session_root=fork, file_read_available=True, spill_quota=quota, max_context_tokens=32768
    )
    restore_phase4(stack, state)
    stack.middleware.prepare_turn()
    views = await request_views(stack.middleware, [*_wire_view(state), Message("user", ["inspect the log"])])
    request = "\n".join(c.text or "" for m in views for c in m.contents)
    excerpt = state["last_words_manifest"][-1]["excerpt"]
    body = path.read_text(encoding="utf-8")
    for text in (request, excerpt, body):
        assert str(original) not in text
        assert " ".join(str(original).split()) not in text
        if missing:
            assert "output unavailable" in text
    if not missing:
        _, path = split_spill_notice(body)
        assert path == str(fork / "tool_results" / original.name)
        assert f"[full output: {path}]" in request and excerpt.endswith(f"[full output: {path}]")
        files = FilesystemTools(SessionEnvironment.capture(), session_dir=fork)
        assert "MIDDLE-BLUE" in files.read_file(path, offset=3002, limit=1)


def _archive_group(root: Path, parent: str, messages: list[Message], *, sub_agent: bool = False) -> Path:
    annotate_message_groups(messages)
    groups = build_scoped_group_timeline(messages, span_start=0, span_end=len(messages), degraded=False).groups
    batch = write_spill_batch(
        root,
        SpillQuota(),
        groups,
        record_dir=sub_agent_dropped_turn_relative_path("Explore", "a1b2c3d4e5f6", 1)
        if sub_agent
        else dropped_turn_relative_path(1),
        absolute_turn=1,
        round_number=1,
        session_id=parent,
    )
    return Path(batch.entries[0].relative_path)


async def _save_shell_archive(store: JsonFileStateStore, parent: str, *, sub_agent: bool = False):
    root = store.session_dir(parent)
    result, original = await _shell_result(root)
    messages = [
        Message("assistant", [Content.from_function_call("c1", "shell", arguments={})]),
        Message("tool", [result]),
    ]
    archive = _archive_group(root, parent, messages, sub_agent=sub_agent)
    await store.save_session(parent, {"messages": messages})
    return original, archive


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("sub_agent", [False, True])
async def test_fork_can_rewrite_a_read_only_archive_copy(tmp_path: Path, missing: bool, sub_agent: bool) -> None:
    store = JsonFileStateStore(tmp_path)
    root = store.session_dir("parent")
    original, archive = await _save_shell_archive(store, "parent", sub_agent=sub_agent)
    if missing:
        original.unlink()
    folder = (root / archive).parent
    directories = [folder, (root / CATALOG_RELATIVE_PATH).parent]
    try:
        for directory in directories:
            directory.chmod(0o500)
        modes = [d.stat().st_mode for d in directories]
        fork = store.session_dir(store.fork_session("parent"))
        assert [d.stat().st_mode for d in directories] == modes
        assert str(original) in (root / archive).read_text(encoding="utf-8")
        body = (fork / archive).read_text(encoding="utf-8")
        expected = "output unavailable" if missing else str(fork.resolve() / "tool_results" / original.name)
        assert expected in body
    finally:
        for directory in reversed(directories):
            directory.chmod(0o700)


async def test_unwritable_manifest_keeps_fork_and_authoritative_catalog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.service.context.compaction import spill

    store = JsonFileStateStore(tmp_path)
    original, archive = await _save_shell_archive(store, "parent")
    original.unlink()
    writer = spill.atomic_write_text

    def fail_manifest(path, text):
        if path.name == spill.MANIFEST_FILE_NAME:
            raise PermissionError("locked manifest")
        return writer(path, text)

    monkeypatch.setattr(spill, "atomic_write_text", fail_manifest)
    fork = store.session_dir(store.fork_session("parent"))
    assert "output unavailable" in (fork / archive).read_text(encoding="utf-8")
    (record,) = catalog_live_records(fork)
    assert record.bytes == (fork / archive).stat().st_size


async def test_archive_changes_only_the_owned_notice_in_a_multi_call_group(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path.resolve())
    root = store.session_dir("parent")
    result, original = await _shell_result(root)
    match = SPILL_NOTICE_PATTERN.search(result.result)
    assert match
    quote = f"## Result\n\n{match[0]}"
    messages = [
        Message(
            "assistant",
            [
                quote,
                Content.from_function_call("c1", "shell", arguments={}),
                Content.from_function_call("c2", "echo", arguments=quote),
            ],
        ),
        Message("tool", [result, Content.from_function_result("c2", result=quote)]),
    ]
    archive = _archive_group(root, "parent", messages)
    before = (root / archive).read_text(encoding="utf-8")
    assert before.count(quote) == 3
    await store.save_session("parent", {"messages": messages})
    fork = store.session_dir(store.fork_session("parent"))
    target = fork / "tool_results" / original.name
    after = (fork / archive).read_text(encoding="utf-8")
    assert result.result in before
    assert after == before.replace(result.result, result.result.replace(str(original), str(target)))


async def test_archive_rewrite_fits_the_windows_fork_path_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The staging dir and atomic writer must fit even for a nested subagent archive."""
    from chrys.foundation.platform.files import _atomic_temp_name
    from chrys.service.context.compaction.spill import sub_agent_dropped_turn_relative_path

    store = JsonFileStateStore(tmp_path)
    parent = "123456789abc"
    _, archive = await _save_shell_archive(store, parent)
    write = fork_spills.atomic_write_owner_only_text
    checked = []

    def verify(path: Path, text: str) -> None:
        staging = path.relative_to(tmp_path).parts[0]
        nested = sub_agent_dropped_turn_relative_path("Explore", parent, 1)
        relative = Path(staging) / nested / _atomic_temp_name(archive.name)
        # A 100-character store root was enough to hit MAX_PATH.
        checked.append(100 + 1 + len(str(relative)))
        write(path, text)

    monkeypatch.setattr(fork_spills, "atomic_write_owner_only_text", verify)
    store.fork_session(parent)
    assert checked and max(checked) < 260


@pytest.mark.parametrize("scenario", ["native", "migration", "foreign"])
async def test_windows_fork_privately_copies_outputs_and_legacy_archives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scenario: str
) -> None:
    source, dest = tmp_path.resolve() / "source", tmp_path.resolve() / "destination"
    store = JsonFileStateStore(source)
    parent = "123456789abc"
    original, archive = await _save_shell_archive(store, parent)
    # Elevated Windows assigns the Administrators group to ordinary copies,
    # os.open-created archives and files imported from a legacy store.
    owned = {original} if scenario == "native" else set()
    create_private = fork_spills.secure_open_owner_only
    read = fork_spills.secure_open_owner_verified_binary

    def record_creation(path, *, write, create):
        fd = create_private(path, write=write, create=create)
        owned.add(path)
        return fd

    def require_owner(path):
        if path not in owned:
            raise PermissionError("group owner")
        return read(path)

    monkeypatch.setattr(fork_spills, "get_platform", lambda: SimpleNamespace(is_windows=True))
    monkeypatch.setattr(fork_spills, "secure_open_owner_only", record_creation)
    monkeypatch.setattr(fork_spills, "secure_open_owner_verified_binary", require_owner)
    if scenario == "migration":
        assert run_session_migration(plan_session_migration(source, dest)).copied == (parent,)
        store = JsonFileStateStore(dest)
        assert {entry.name for entry in owned} == {archive.name, original.name}
        # Migration publishes the staging directory under the original session ID.
        owned = {dest / parent / "tool_results" / original.name, dest / parent / archive}

    child = store.session_dir(store.fork_session(parent))
    target = child / "tool_results" / original.name
    with secure_open_owner_only_binary(child / archive) as stream:
        body = stream.read()
    if scenario == "foreign":
        assert not target.exists()
        assert b"output unavailable" in body
    else:
        with secure_open_owner_only_binary(target) as stream:
            assert stream.read() == _OUTPUT.encode()
        assert str(target).encode() in body


def _assert_recount_matches(messages: list[Message]) -> None:
    tokenizer = MixedLanguageTokenizer()
    annotate_token_counts(messages, tokenizer=tokenizer)
    incremental = included_token_count(messages)
    annotate_token_counts(messages, tokenizer=tokenizer, force_retokenize=True)
    assert included_token_count(messages) == incremental


async def test_fork_relocates_compaction_pointer_only_in_its_own_summary(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    result, original = await _shell_result(store.session_dir("parent"))
    messages = [
        Message("assistant", [Content.from_function_call("c1", "shell", arguments={})]),
        Message("tool", [result]),
    ]
    _compact_group(messages, "group", messages.copy(), ledger=ExclusionLedger(), tokenizer=MixedLanguageTokenizer())
    summary = messages[0].text
    assert f"[full output: {original}]" in summary
    messages.append(Message("assistant", [summary]))
    annotate_token_counts(messages, tokenizer=MixedLanguageTokenizer())
    await store.save_session("parent", {"messages": messages})

    fork = store.fork_session("parent")
    saved = await store.load_session(fork)
    assert saved is not None
    expected = store.session_dir(fork).resolve() / "tool_results" / original.name
    assert f"[full output: {expected}]" in saved["messages"][0].text
    assert saved["messages"][-1].text == summary
    _assert_recount_matches(saved["messages"])


async def test_fork_relocates_mcp_text_without_touching_copied_notices_or_other_items(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    parent = store.session_dir("parent")
    printed, _ = await _shell_result(parent)
    image = Content.from_data(b"png", media_type="image/png")

    @tool(name="lookup", kind="mcp")
    async def lookup() -> list[Content]:
        return await truncate_mcp_result(
            [Content.from_text(printed.result), image, Content.from_text(_OUTPUT), Content.from_text("end")],
            1200,
            parent,
        )

    loop, _wire = _stack([_call_response(("c1", "lookup", {})), _text_response()])
    response = await loop.get_response([_user()], options={"tools": [lookup]})
    result = _result_contents(response)[0]
    _, original = split_spill_notice(result.items[2].text)
    assert original and Path(original).name.startswith("mcp_")
    await store.save_session("parent", {"messages": [Message("tool", [result])]})
    child = store.fork_session("parent")
    state = await store.load_session(child)
    assert state is not None
    saved = state["messages"][0].contents[0]
    assert saved.items[0].text == printed.result
    assert saved.items[1].uri == image.uri
    expected = store.session_dir(child).resolve() / "tool_results" / Path(original).name
    assert str(expected) in saved.items[2].text
    assert str(expected) in saved.result
    assert expected.read_bytes() == Path(original).read_bytes()


async def test_legacy_fork_rebinds_a_known_ancestor_only(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    ancestor = "019f2a3b-1234-4567-89ab-123456789abc"
    result, original = await _shell_result(store.session_dir(ancestor))
    result.additional_properties[TOOL_RESULT_FACTS_KEY].pop("spill_name", None)
    local = store.session_dir("parent") / "tool_results" / original.name
    atomic_write_owner_only_text(local, _OUTPUT)
    original.unlink()
    other = str(tmp_path.resolve() / "unrelated" / "tool_results" / original.name)
    quoted = result.result.replace(str(original), other)
    foreign = Content.from_function_result("foreign", result=quoted, additional_properties=result.additional_properties)
    await store.save_session("parent", {"messages": [Message("tool", [result, foreign])]}, parent_session_id=ancestor)
    fork = store.fork_session("parent")
    saved = await store.load_session(fork)
    assert saved is not None
    restored, untouched = saved["messages"][0].contents
    expected = store.session_dir(fork).resolve() / "tool_results" / original.name
    assert str(expected) in restored.result
    assert untouched.result == quoted


async def test_legacy_ambiguous_notice_stays_verbatim(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    result, _ = await _shell_result(store.session_dir("parent"))
    other, _ = await _shell_result(store.session_dir("parent"))
    quoted = result.result + "\n" + other.result
    result.additional_properties[TOOL_RESULT_FACTS_KEY].pop("spill_name", None)
    ambiguous = Content.from_function_result(
        "ambiguous", result=quoted, additional_properties=result.additional_properties
    )
    await store.save_session("parent", {"messages": [Message("tool", [ambiguous])]})

    saved = await store.load_session(store.fork_session("parent"))
    assert saved is not None
    restored = saved["messages"][0].contents[0]
    assert restored.result == restored.items[0].text == quoted


async def test_fork_relocates_spills_in_kernel_subagent_audit(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    parent = store.session_dir("parent")
    result, original = await _shell_result(parent)
    await store.save_session("parent", {"messages": [Message("user", ["inspect"])]})
    audit = Path("sub_agents/sessions/Explore_a1b2c3d4e5f6.json")
    record = {
        "meta": {"parent_session_id": "parent", "runner": "kernel"},
        "state": {"messages": [Message("tool", [result]).to_dict()]},
    }
    atomic_write_owner_only_text(parent / audit, json.dumps(record))
    child = store.session_dir(store.fork_session("parent"))
    copied = json.loads((child / audit).read_text(encoding="utf-8"))
    restored = copied["state"]["messages"][0]["contents"][0]
    assert str(child.resolve() / "tool_results" / original.name) in restored["result"]
    assert restored["result"] == restored["items"][0]["text"]


@pytest.mark.parametrize("legacy", [False, True])
async def test_fork_relocates_spill_after_session_storage_migration(tmp_path: Path, legacy: bool) -> None:
    source, dest = tmp_path / "source", tmp_path / "destination" / "workspace" / "sessions"
    store = JsonFileStateStore(source)
    parent = "123456789abc"
    result, original = await _shell_result(store.session_dir(parent))
    if legacy:
        result.additional_properties[TOOL_RESULT_FACTS_KEY].pop("spill_name", None)
    messages = [Message("tool", [result])]
    annotate_token_counts(messages, tokenizer=MixedLanguageTokenizer())
    await store.save_session(parent, {"messages": messages})
    report = run_session_migration(plan_session_migration(source, dest))
    assert report.copied == (parent,)
    source.rename(tmp_path / "archived")

    moved = JsonFileStateStore(dest)
    fork = moved.fork_session(parent)
    await moved.delete_session(parent)
    restored = await JsonFileStateStore(dest).load_session(fork)
    assert restored is not None
    _assert_recount_matches(restored["messages"])
    _, path = split_spill_notice(restored["messages"][0].contents[0].result)
    assert path == str(moved.session_dir(fork).resolve() / "tool_results" / original.name)
    assert Path(path).read_bytes() == _OUTPUT.encode()


async def test_fork_of_old_grandchild_recovers_spill_without_the_original_sessions(tmp_path: Path) -> None:
    store = JsonFileStateStore(tmp_path)
    original_id = "123456789abc"
    result, original = await _shell_result(store.session_dir(original_id))
    result.additional_properties[TOOL_RESULT_FACTS_KEY].pop("spill_name", None)
    messages = [Message("tool", [result])]
    await store.save_session(original_id, {"messages": messages})
    parent = original_id
    for _ in range(2):
        child = store.fork_session(parent)
        # Reproduce the old writer: identity changed, both text copies still
        # carry the notice first written by the now-deleted grandparent.
        await store.save_session(child, {"messages": messages}, parent_session_id=parent)
        await store.delete_session(parent)
        parent = child
    assert not original.exists()
    fork = store.fork_session(parent)
    restored = await JsonFileStateStore(tmp_path).load_session(fork)
    assert restored is not None
    _, path = split_spill_notice(restored["messages"][0].contents[0].result)
    assert path == str(store.session_dir(fork).resolve() / "tool_results" / original.name)
    assert Path(path).read_bytes() == _OUTPUT.encode()


@pytest.mark.parametrize("missing", [False, True])
async def test_legacy_fork_subagent_replay_relocates_ancestor_spill(tmp_path: Path, missing: bool) -> None:
    store = JsonFileStateStore(tmp_path)
    original_id = "123456789abc"
    result, original = await _shell_result(store.session_dir(original_id))
    result.additional_properties[TOOL_RESULT_FACTS_KEY].pop("spill_name", None)
    await store.save_session(original_id, {"messages": [Message("user", ["inspect"])]})
    parent_id = store.fork_session(original_id)
    parent = store.session_dir(parent_id)
    # Old forks updated the audit's parent ID but retained the ancestor's
    # absolute path inside the result. Use the actual audit writer and the
    # same transcript loader the TUI invokes on opening subagent details.
    writer = SubAgentSessionLogWriter(
        parent_session_dir=parent,
        parent_session_id=parent_id,
        invocation_id="a1b2c3d4e5f6",
        tool_name="Explore",
        agent_profile="Explore",
        agent_display_name="Explore",
        prompt="inspect",
        parent_provider_call_id="outer",
        parent_event_call_id="outer",
    )
    messages = [
        Message("assistant", [Content.from_function_call("c1", "shell", arguments={})]),
        Message("tool", [result]),
    ]
    assert await writer.write(status="completed", state={"messages": messages}, ended=True)
    await store.delete_session(original_id)
    if missing:
        (parent / "tool_results" / original.name).unlink()
    child = store.session_dir(store.fork_session(parent_id))
    await store.delete_session(parent_id)

    transcript = await load_persisted_sub_agent_transcript(child, writer.log_file_name)
    assert transcript is not None
    saved = transcript.messages[1]["contents"][0]
    assert saved["result"] == saved["items"][0]["text"]
    _, path = split_spill_notice(saved["result"])
    if missing:
        assert path is None and "output unavailable" in saved["result"]
    else:
        assert path
        files = FilesystemTools(SessionEnvironment.capture(), session_dir=child)
        assert "600|MIDDLE-BLUE" in files.read_file(path, offset=599, limit=3)
        assert path == str(child.resolve() / "tool_results" / original.name)
