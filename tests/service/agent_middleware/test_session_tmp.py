# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise real tool invocation through approval, including the bound publication target."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
from dataclasses import replace

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.events.bus import EventBus
from chrys.foundation.events.types import ApprovalRequest, ApprovalResponse
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import Workspace
from chrys.foundation.platform.process import windows_hidden_subprocess_kwargs
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.agent_middleware.control.approval import ApprovalMiddleware
from chrys.service.agent_middleware.reminders.runtime_env import RuntimeEnvSource
from chrys.service.approval.formal import build_formal_user_prompt
from chrys.service.approval.policy import ApprovalMode, ApprovalPolicy
from chrys.service.approval.review_types import ApprovalReviewRequest, JudgeVerdict, build_user_prompt
from chrys.service.profiles.agents.schema import ApprovalConfig, ToolsConfig
from chrys.service.tools import packs
from chrys.service.tools.names import chrys_reserved_tool_names
from tests.support.secure_files import plant_owner_only_bytes
from tests.support.symlinks import junction_or_skip, symlink_or_skip


class Judge:
    def __init__(self):
        self.reviews = []

    async def evaluate_request(self, request: ApprovalReviewRequest):
        self.reviews.append(request.judge_input)
        return JudgeVerdict(True, "test")


@pytest.fixture
def build(tmp_path, request):
    cwd = tmp_path / "work"
    cwd.mkdir()
    session = tmp_path.resolve() / "sessions" / "example"
    if link := getattr(request, "param", None):
        archive = tmp_path.resolve() / "archive"
        archive.mkdir()
        session.parent.mkdir()
        if link == "junction":
            junction_or_skip(session, archive)
        else:
            symlink_or_skip(session, archive, target_is_directory=True)
    return packs.ToolBuild(
        tools=ToolsConfig(builtins=["filesystem.write", "filesystem.read"]),
        agent_name="General",
        runtime=SessionEnvironment.capture("example", Workspace.from_cwd(str(cwd))),
        session_id="example",
        session_dir=session,
        settings=Settings(),
    )


@pytest.fixture
async def calls(build):
    bus = EventBus()
    tools = {t.name: t for t in (await packs.assemble_tools(build)).tools}
    judge = Judge()
    requests = []
    middleware = ApprovalMiddleware(
        ApprovalPolicy(ApprovalConfig(default="require")),
        bus,
        session_id=build.session_id,
        workspace_cwd=build.runtime.cwd,
        approval_mode=ApprovalMode.AUTO,
        approval_judge=judge,
        allow_git_writes=lambda: False,
    )

    async def respond(event):
        requests.append(event)
        if not event.judging:
            await bus.publish(ApprovalResponse(request_id=event.request_id, approved=False))

    async def call(name, path, **args):
        tool = tools[name]
        ctx = FunctionInvocationContext(tool, {"path": str(path), **args})

        async def execute():
            result = await tool.invoke(arguments=ctx.arguments, context=ctx)
            ctx.result = "".join(getattr(item, "text", "") or "" for item in result)

        await middleware.process(ctx, execute)
        return ctx.result

    await bus.subscribe(ApprovalRequest, respond)
    try:
        yield call, middleware, requests, judge.reviews, build.session_dir / "tmp"
    finally:
        await middleware.close()
        await bus.unsubscribe(ApprovalRequest, respond)


@pytest.mark.parametrize("mode", [ApprovalMode.MANUAL, ApprovalMode.AUTO, ApprovalMode.BYPASS])
async def test_repeated_edits_need_no_approval(calls, mode):
    call, mw, requests, reviews, root = calls
    mw.set_approval_mode(mode)
    path = root / "agents" / "任务 1" / "check.mjs"
    assert "Written" in await call("write_file", path, content="console.log(1)")
    for i in range(1, 4):
        assert "Replaced" in await call("edit_file", path, old_string=str(i), new_string=str(i + 1))
    assert path.read_text() == "console.log(4)"
    assert "Written" in await call("write_file", path, content="console.log(5)", overwrite=True)
    assert not requests and not reviews
    if mode != ApprovalMode.BYPASS:
        assert [d["scope"] for d in mw.drain_decisions()] == ["session_tmp"] * 5


async def test_clear_sensitive_and_delete_reach_both_judge_formats(calls):
    call, _, requests, reviews, root = calls
    path = root / "main" / "a.py"
    await call("write_file", path, content="test")
    await call("edit_file", path, old_string="test", new_string="  ")
    await call("write_file", path, overwrite=True, content="ok")
    await call("write_file", path, overwrite=True, content="")
    await call("write_file", root / ".env", content="fixture")
    secret = "ghp_" + "x" * 24
    await call("write_file", root / "notes.txt", content=secret)
    await call("delete_session_tmp", path)
    assert not path.exists()
    assert [item.session_tmp["operation"] for item in reviews] == ["clear", "clear", "write", "write", "delete"]
    assert all(r.judging and not r.human_only and not r.reuse_offer for r in requests)
    for review in reviews:
        for prompt in (build_user_prompt(review), build_formal_user_prompt(review, [])):
            assert "session_tmp" in prompt and secret not in prompt
    assert reviews[2].session_tmp["sensitive"] and reviews[3].session_tmp["sensitive"]


async def test_ordinary_script_and_credential_urls(calls):
    call, _, requests, reviews, root = calls
    path = root / "main" / "sort.py"
    script = (
        "# Bearer token parsing at https://example.invalid/docs?page=2#examples\n"
        "print(sorted(['b', 'a'], key=str.lower))\n"
        "results.sort(key=len)\n"
        "results.sort(\n    key=lambda x: len(x),\n)\n"
        "if key == 'a': pass\n"
        "d = {key: value for key, value in items}\n"
        "def lookup(key: str) -> str: return key.upper()\n"
    )
    assert "Written" in await call("write_file", path, content=script)
    assert "Replaced" in await call("edit_file", path, old_string="lower", new_string="upper")
    assert not requests and not reviews

    sensitive = (
        'url = "https://user:example@host.invalid/"',
        'url = "https://host.invalid/?session=example"',
        'client(key="example")',
        "key=example",
        "key: example",
    )
    for i, content in enumerate(sensitive):
        await call("write_file", root / f"fetch{i}.py", content=content)
    assert len(reviews) == len(sensitive)
    assert all(review.session_tmp["sensitive"] and set(review.args) == {"path"} for review in reviews)


async def test_empty_write_without_overwrite_does_not_request_clearance(calls):
    call, _, requests, reviews, root = calls
    path = root / "example"
    await call("write_file", path, content="preserve")
    assert "already exists" in await call("write_file", path, content="")
    assert path.read_text() == "preserve" and not requests and not reviews


@pytest.mark.skipif(os.name == "nt", reason="Windows path length depends on the host long path policy")
async def test_long_session_tmp_name_leaves_room_for_atomic_publication(calls):
    call, _, requests, reviews, root = calls
    path = root / ("a" * 240 + ".txt")
    assert "Written" in await call("write_file", path, content="first")
    assert "Replaced" in await call("edit_file", path, old_string="first", new_string="second")
    assert path.read_text() == "second" and not requests and not reviews
    assert list(root.iterdir()) == [path]


async def test_manual_denial_and_unrelated_external_paths(calls):
    call, mw, requests, reviews, root = calls
    path = root / "main" / "check"
    await call("write_file", path, content="keep")
    for outside in [
        root.parent / "session.json",
        root.parent / "tmp2" / "other",
        root.parents[1] / "another" / "tmp" / "other",
    ]:
        await call("write_file", outside, content="other")
        assert requests[-1].human_only and not outside.exists()
    mw.set_approval_mode(ApprovalMode.MANUAL)
    await call("delete_session_tmp", path)
    await call("write_file", path, overwrite=True, content="")
    assert len(requests) == 5 and not reviews
    assert path.read_text() == "keep"


@pytest.mark.parametrize("build", ["symlink", "junction"], indirect=True)
async def test_linked_session_uses_its_archive_but_never_follows_links_below_it(build, calls, tmp_path):
    call, mw, requests, reviews, root = calls
    path = root / "main" / "check.txt"
    assert str(path.parent) == packs.session_tmp_dir(build, "main")
    assert "Written" in await call("write_file", path, content="before")
    assert "Replaced" in await call("edit_file", path.resolve(), old_string="before", new_string="after")
    assert not requests and not reviews
    assert "after" in await call("read_file", path)
    await call("delete_session_tmp", path)
    assert not path.exists() and reviews[-1].session_tmp["root"] == str(root.resolve())
    assert reviews[-1].session_tmp["target"] == str(path.relative_to(root))

    sibling = build.session_dir.with_name("EXAMPLE")
    if not sibling.exists():
        await call("write_file", sibling / "tmp" / "other", content="other")
        assert requests[-1].human_only and not sibling.exists()

    mw.set_approval_mode(ApprovalMode.BYPASS)
    assert "Written" in await call("write_file", path, content="again")
    outside = tmp_path / "outside"
    outside.mkdir()
    symlink_or_skip(root / "linked", outside, target_is_directory=True)
    assert "Error:" in await call("write_file", root / "linked" / "test", content="bad")
    assert not (outside / "test").exists()


@pytest.mark.parametrize("build", ["symlink"], indirect=True)
async def test_session_link_retarget_does_not_move_tmp_approval(build, calls, tmp_path):
    call, _, requests, reviews, root = calls
    other = tmp_path / "other"
    other.mkdir()
    build.session_dir.unlink()
    symlink_or_skip(build.session_dir, other, target_is_directory=True)
    assert "Error:" in await call("write_file", root / "test.txt", content="bad")
    assert not (other / "tmp").exists() and not requests and not reviews


@pytest.mark.skipif(os.name != "nt", reason="Windows stored file name validation")
async def test_windows_session_tmp_checks_the_stored_leaf_spelling(calls):
    call, _, requests, reviews, root = calls
    path = root / "Report.txt"
    alternate = root / "report.txt"
    assert "Written" in await call("write_file", path, content="before")
    if not alternate.exists():
        pytest.skip("Case-sensitive directory")
    assert alternate.samefile(path)
    assert os.path.realpath(alternate, strict=True) == str(path)
    result = await call("edit_file", alternate, old_string="before", new_string="changed")
    assert "Expected a regular, unlinked session temporary file" in result
    assert path.read_text() == "before"
    assert "Replaced" in await call("edit_file", path, old_string="before", new_string="after")
    assert not requests and not reviews


async def test_invalid_cleanup_and_linked_files_are_never_auto_approved(calls, tmp_path):
    call, _, requests, reviews, root = calls
    root.mkdir(parents=True)
    other = tmp_path / "outside"
    plant_owner_only_bytes(other, b"keep")
    for path in (root, other, root / ".." / "tmp" / "x"):
        assert "Error:" in await call("delete_session_tmp", path)
    linked = root / "link"
    symlink_or_skip(linked, other)
    parent = root / "linked"
    symlink_or_skip(parent, tmp_path, target_is_directory=True)
    for path in (linked, parent / "outside"):
        assert "Error:" in await call("delete_session_tmp", path)
        assert "Error:" in await call("write_file", path, overwrite=True, content="bad")
    assert other.read_text() == "keep" and not reviews and not requests


async def test_cleanup_waits_for_a_pending_write_and_rechecks_the_file(calls, monkeypatch):
    import asyncio
    import threading

    from chrys.foundation.platform.files import atomic_write_owner_only_bytes
    from chrys.service.tools.builtins import filesystem
    from tests.support.waiting import wait_for

    call, mw, _, _, root = calls
    mw.set_approval_mode(ApprovalMode.BYPASS)
    path = root / "shared"
    await call("write_file", path, content="original")
    lock_for = filesystem._fs_write_lock
    waiting = threading.Event()

    def observed_lock(name, cwd):
        lock = lock_for(name, cwd)
        waiting.set()
        return lock

    monkeypatch.setattr(filesystem, "_fs_write_lock", observed_lock)
    # Simulate an edit between planning and publishing its new file.
    async with asyncio.TaskGroup() as group:
        with lock_for(str(path), None):
            cleanup = group.create_task(call("delete_session_tmp", path))
            await wait_for(lambda: waiting.is_set() or cleanup.done(), description="cleanup waiting for edit")
            assert not cleanup.done()
            atomic_write_owner_only_bytes(path, b"updated")
    assert "Error:" in cleanup.result()
    assert path.read_bytes() == b"updated"


async def test_delete_rechecks_identity_after_review(calls):
    call, mw, _, _, root = calls
    path = root / "target"
    await call("write_file", path, content="original")

    async def change(_):
        path.unlink()
        plant_owner_only_bytes(path, b"changed")

    await mw._bus.subscribe(ApprovalRequest, change)
    try:
        assert "Error:" in await call("delete_session_tmp", path)
        assert path.read_text() == "changed"
    finally:
        await mw._bus.unsubscribe(ApprovalRequest, change)


def test_session_tmp_imports_before_mutation_tracker(tmp_path):
    # This test module already loaded the tracker through the approval middleware.
    home = str(tmp_path)
    subprocess.run(
        [sys.executable, "-c", "import chrys.service.tools.session_tmp"],
        env={**os.environ, "HOME": home, "USERPROFILE": home, "APPDATA": home},
        stdin=subprocess.DEVNULL,
        check=True,
        **windows_hidden_subprocess_kwargs(),
    )


async def test_tool_registration_and_runtime_hint(build):
    assert "delete_session_tmp" in chrys_reserved_tool_names()
    local_tools = {t.name: t for t in (await packs.assemble_tools(build)).tools}
    read_only = replace(build, tools=ToolsConfig(builtins=["filesystem.read"]))
    assert packs.session_tmp_dir(read_only, "main") is None
    assert "delete_session_tmp" not in {t.name for t in (await packs.assemble_tools(read_only)).tools}
    assert packs.session_tmp_dir(replace(build, session_dir=None), "main") is None
    remote = replace(build, settings=Settings(sandbox_enabled=True, sandbox_backend="jiuwenbox"))
    assert packs.session_tmp_dir(remote, "main") is None
    remote_tools = {t.name: t for t in (await packs.assemble_tools(remote)).tools}
    assert "delete_session_tmp" not in remote_tools
    for name in ("write_file", "edit_file"):
        assert "0600" in local_tools[name].description and "0700" in local_tools[name].description
        assert "session temporary path" not in remote_tools[name].description

    def hint(task):
        directory = packs.session_tmp_dir(build, "agents", task)
        return RuntimeEnvSource(build.runtime, shell_tool_enabled=True, session_tmp_dir=directory).snapshot()

    assert hint("agent1") != hint("agent2")
    assert "delete_session_tmp" in hint("agent1")


@pytest.mark.parametrize(("active", "shell"), [(True, True), (False, True), (True, False)])
def test_session_tmp_hint_describes_only_active_shell_restrictions(build, monkeypatch, active, shell):
    from types import SimpleNamespace

    from chrys.foundation import guard

    monkeypatch.setattr(guard, "current", lambda: SimpleNamespace(active=active))
    hint = RuntimeEnvSource(
        build.runtime, shell_tool_enabled=shell, session_tmp_dir=packs.session_tmp_dir(build, "main")
    ).snapshot()
    assert hint and "write_file creates missing directories" in hint
    assert ("cannot write here" in hint) == (active and shell)
    assert ("outside session storage" in hint) == (active and shell)


async def test_failed_tmp_edit_classifies_the_original_before_returning_errors(calls):
    call, _, requests, reviews, root = calls
    path = root / "notes.txt"
    await call("write_file", path, content="repeat repeat")
    assert "not found" in await call("edit_file", path, old_string="absent", new_string="ok")
    assert "appears 2 times" in await call("edit_file", path, old_string="repeat", new_string="ok")
    assert not requests and not reviews
    assert path.read_text() == "repeat repeat"

    secret = "ghp_" + "x" * 24
    await call("write_file", path, overwrite=True, content=secret)
    assert "not found" in await call("edit_file", path, old_string="absent", new_string="ok")
    assert reviews[-1].session_tmp["operation"] == "unresolved"
    assert reviews[-1].session_tmp["sensitive"] and set(reviews[-1].args) == {"path"}
    assert path.read_text() == secret


async def test_tmp_sensitive_reads_split_credentials_and_failed_edits(calls):
    call, _, _, reviews, root = calls
    path = root / "check"
    await call("write_file", path, content="ghp_" + "x" * 12)
    await call("edit_file", path, old_string="x" * 12, new_string="x" * 24)
    await call("edit_file", path, old_string="absent", new_string="ghp_" + "z" * 24)
    await call("delete_session_tmp", path)
    await call("write_file", root / ".env", content="example")
    await call("read_file", root / ".env")
    assert [review.session_tmp["operation"] for review in reviews] == ["edit", "unresolved", "delete", "write", "read"]
    assert all(review.session_tmp["sensitive"] and set(review.args) == {"path"} for review in reviews)


async def test_tmp_read_checks_the_unique_whitespace_match(calls):
    call, mw, requests, reviews, root = calls
    mw._policy = ApprovalPolicy(ApprovalConfig(default="auto"))
    path = root / "Sample\u202fAM.txt"
    requested = root / "Sample AM.txt"
    await call("write_file", path, content="measurement")
    assert "measurement" in await call("read_file", requested)
    assert not reviews

    secret = "ghp_" + "q" * 24
    await call("write_file", path, overwrite=True, content=secret)
    assert secret in await call("read_file", requested, limit=1)
    assert requests[-1].args == {"path": str(path), "limit": 1}
    assert reviews[-1].args == {"path": str(path)}
    assert reviews[-1].session_tmp["operation"] == "read"
    assert reviews[-1].session_tmp["target"] == path.name
    assert reviews[-1].session_tmp["sensitive"]


async def test_required_tmp_read_shows_resolved_path_without_dropping_options(calls):
    call, _, requests, reviews, root = calls
    path = root / "Sample\u202fAM.txt"
    await call("write_file", path, content="measurement")
    assert "measurement" in await call("read_file", root / "Sample AM.txt", limit=1)
    assert requests[-1].args == reviews[-1].args == {"path": str(path), "limit": 1}


async def test_session_tmp_reads_classify_contents_and_recheck_identity(calls):
    call, mw, requests, reviews, root = calls
    mw._policy = ApprovalPolicy(ApprovalConfig(default="auto"))
    path = root / "notes.txt"
    await call("write_file", path, content="ordinary")
    assert "ordinary" in await call("read_file", path)
    assert not requests
    secret = "ghp_" + "q" * 24
    path.unlink()
    plant_owner_only_bytes(path, secret.encode())

    async def replace_on_review(_):
        path.unlink()
        plant_owner_only_bytes(path, b"replacement")

    await mw._bus.subscribe(ApprovalRequest, replace_on_review)
    try:
        result = await call("read_file", path)
    finally:
        await mw._bus.unsubscribe(ApprovalRequest, replace_on_review)
    assert reviews[0].session_tmp["operation"] == "read"
    assert reviews[0].session_tmp["sensitive"] and set(reviews[0].args) == {"path"}
    assert "Error:" in result and "replacement" not in result and secret not in result


async def test_binary_and_oversize_edits_are_not_auto_approved(calls):
    call, mw, requests, reviews, root = calls
    root.mkdir(parents=True)
    path = root / "example.pdf"
    plant_owner_only_bytes(path, b"%PDF-1.7\nhello")
    result = await call("edit_file", path, old_string="hello", new_string="changed")
    assert "binary" in result and path.read_bytes() == b"%PDF-1.7\nhello"
    assert reviews[0].session_tmp["operation"] == "unresolved"
    assert reviews[0].session_tmp["sensitive"] and set(reviews[0].args) == {"path"}
    large = root / "large.txt"
    plant_owner_only_bytes(large, b"a" * (1024 * 1024) + b"b")
    mw.set_approval_mode(ApprovalMode.MANUAL)
    await call("edit_file", large, old_string="b", new_string="c")
    assert len(requests) == 2 and large.read_bytes().endswith(b"b")


@pytest.mark.skipif(os.name == "nt", reason="POSIX script mode")
async def test_session_tmp_preserves_owner_execute_without_granting_other_access(calls):
    call, _, _, _, root = calls
    for name, text, mode in (("task", "#!/bin/sh\necho 1", 0o700), ("task.sh", "echo 1", 0o700), ("data", "1", 0o600)):
        path = root / name
        await call("write_file", path, content=text)
        assert stat.S_IMODE(path.stat().st_mode) == mode
        await call("edit_file", path, old_string="1", new_string="2")
        assert stat.S_IMODE(path.stat().st_mode) == mode


@pytest.mark.parametrize("existing", [True, False])
async def test_session_tmp_uses_on_disk_parent_spelling(calls, existing):
    from chrys.foundation.platform.files import directory_ignores_case

    call, mw, requests, reviews, root = calls
    root.parent.mkdir(parents=True)
    if existing:
        root.mkdir()
    alternate = root.with_name("TMP")
    path = alternate / "child" / "test.txt"
    if not directory_ignores_case(str(root.parent)):
        await call("write_file", path, content="ok")
        assert not path.exists() and not reviews
        return
    assert "Written" in await call("write_file", path, content="ok")
    assert "Replaced" in await call("edit_file", path, old_string="ok", new_string="done")
    actual = root / "child" / "test.txt"
    assert not requests and actual.read_text() == "done"
    mw._policy = ApprovalPolicy(ApprovalConfig(default="auto"))
    await call("write_file", actual, overwrite=True, content="ghp_" + "x" * 24)
    await call("read_file", path)
    await call("delete_session_tmp", path)
    assert not actual.exists()
    assert [r.session_tmp["operation"] for r in reviews] == ["write", "read", "delete"]
    assert all(r.session_tmp["sensitive"] for r in reviews)


def test_session_tmp_concurrent_create_and_replace(tmp_path):
    from chrys.foundation.platform.files import atomic_write_owner_only_bytes
    from chrys.service.tools.session_tmp import SessionTmpFile

    root = tmp_path.resolve() / "tmp"
    root.mkdir()
    path = root / "first"
    target = SessionTmpFile.capture(root, str(path), str(root))
    plant_owner_only_bytes(path, b"keep")
    with pytest.raises(ValueError, match="changed"):
        target.write(b"wrong")
    with pytest.raises(FileExistsError):
        atomic_write_owner_only_bytes(path, b"wrong", create_only=True)
    assert path.read_bytes() == b"keep"


def test_session_tmp_hard_links(tmp_path):
    from chrys.service.tools.session_tmp import SessionTmpFile

    root = tmp_path.resolve() / "tmp"
    root.mkdir()
    path = root / "linked"
    outside = tmp_path / "file"
    plant_owner_only_bytes(outside, b"keep")
    try:
        path.hardlink_to(outside)
    except OSError:
        pytest.skip("hard links unavailable")
    with pytest.raises(ValueError, match="regular"):
        SessionTmpFile.capture(root, str(path), str(root))


def test_windows_session_tmp_rejects_junctions_and_reserved_names(tmp_path):
    from chrys.service.tools.session_tmp import SessionTmpFile

    root = tmp_path.resolve() / "tmp"
    root.mkdir()
    outside = tmp_path.resolve() / "outside"
    outside.mkdir()
    junction_or_skip(root / "linked", outside)
    with pytest.raises(OSError, match="reparse point"):
        SessionTmpFile.capture(root, str(root / "linked" / "file.txt"), str(root))
    for name in ("CON.txt", "report.txt:stream"):
        with pytest.raises(ValueError, match="Reserved"):
            SessionTmpFile.capture(root, str(root / name), str(root))


def test_windows_signature_handles_narrower_volume_and_file_ids(monkeypatch):
    from types import SimpleNamespace

    from chrys.foundation.platform import files

    info = SimpleNamespace(st_dev=47, st_ino=101, st_size=4, st_mtime_ns=19)
    monkeypatch.setattr(files, "_is_windows", lambda: True)
    sig = (info.st_dev | (1 << 48), info.st_ino | (1 << 96), info.st_size, info.st_mtime_ns)
    assert files.matches_file_signature(info, sig)
    assert not files.matches_file_signature(info, (*sig[:3], info.st_mtime_ns + 1))
