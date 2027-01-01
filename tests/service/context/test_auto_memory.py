# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Auto Memory settings, index loading, budgets, rendering and gentle turn reminders."""

from __future__ import annotations

import asyncio
import os
import time
from collections.abc import Sequence
from pathlib import Path
from types import SimpleNamespace

import pytest

from chrys.foundation import auto_memory_paths as auto_memory_paths_module
from chrys.foundation.auto_memory_paths import (
    auto_memory_global_dir,
    auto_memory_index_path,
    auto_memory_project_dir,
    auto_memory_root,
)
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import load_settings
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.kernel import Content, Message
from chrys.kernel.middleware import ChatContext
from chrys.service.agent_middleware.system_reminder import (
    AUTO_MEMORY_GENTLE_REMINDER,
    AUTO_MEMORY_REMINDER_TURNS,
    SystemReminderMiddleware,
    wrap_system_reminder,
)
from chrys.service.context import auto_memory as auto_memory_module
from chrys.service.context.auto_memory import (
    _READ_ONLY_GUIDANCE,
    _READ_WRITE_GUIDANCE,
    AUTO_MEMORY_TOKEN_LIMIT,
    GUIDANCE_VERSION,
    MAX_INDEX_BYTES,
    MAX_INDEX_LINES,
    _LayerRequest,
    _RawLayer,
    _read_layers_limited,
    _read_memory_index_sync,
    _render_reminder,
    _token_budget_units,
    _units,
    _WorkspaceCandidate,
)
from tests.service.context._auto_memory_helpers import (
    _isolate_git_home,
    _patch_module_os,
    _prepare,
    _replay_workspace_probes,
    _workspace_scope,
    _write_bytes,
    _write_index,
)
from tests.support.reminder_calls import enrich_call, establish_request
from tests.support.symlinks import symlink_or_skip


def test_memory_settings_default_off_and_load_enabled(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    assert Settings().memory_enabled is False

    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    (config_dir / "settings.yaml").write_text("memory:\n  enabled: true\n", encoding="utf-8")
    freeze_process_env()
    loaded = load_settings()
    assert loaded.settings.memory_enabled is True


def test_memory_settings_cannot_be_enabled_from_workdir(tmp_path: Path) -> None:
    config_dir = get_platform().config_dir
    config_dir.mkdir(parents=True, exist_ok=True)
    (config_dir / "settings.yaml").write_text("workdir:\n  config_enabled: true\n", encoding="utf-8")
    workdir = tmp_path / "workspace"
    (workdir / ".chrys").mkdir(parents=True)
    (workdir / ".chrys" / "settings.yaml").write_text("memory:\n  enabled: true\n", encoding="utf-8")
    freeze_process_env()
    loaded = load_settings(workdir=workdir)
    assert loaded.settings.memory_enabled is False
    assert {warning.key for warning in loaded.warnings} == {"memory.enabled"}


def test_auto_memory_guidance_v4_matches_consensus_contracts() -> None:
    assert GUIDANCE_VERSION == 4
    banned_examples = ("orca", "./dev.sh", "--fast", "make all", "Local build", "local-build.md")
    for guidance in (_READ_WRITE_GUIDANCE, _READ_ONLY_GUIDANCE):
        assert (
            "Current user instructions, project rules, and configured permissions take precedence over memory"
            in guidance
        )
        assert "primary Project scope" in guidance
        assert "reference scope" in guidance
        assert "cross-project preferences in Global" in guidance
        assert "same-directory relative Markdown link" in guidance
        assert "retrieval summary" in guidance
        assert "applies_when" in guidance
        assert "Use a topic only when its `applies_when` condition applies" in guidance
        assert "require no migration" in guidance
        assert "direct single-file relative Markdown links within the same memory layer" in guidance
        assert "absolute links, parent-directory links, or chained links" in guidance
        assert "Do not run commands, search the repository or other directories" in guidance
        assert guidance.count("Do not run commands, search the repository or other directories") == 1
        assert "for that purpose" in guidance
        assert "does not restrict inspecting code or running commands for a normal task" in guidance
        assert "target worktree" in guidance
        assert "target code or specified version" in guidance
        assert "without silently changing the user's preference" in guidance
        assert "exists, is executable, or was verified" in guidance
        assert "stop immediately; do not retry, ask again, or try another tool" in guidance
        assert "context budget" not in guidance
        assert "cost tokens" not in guidance
        for banned in banned_examples:
            assert banned not in guidance

    write = _READ_WRITE_GUIDANCE
    assert "plain, headerless index" in write
    assert "most important entries first" in write
    assert "- [<title>](<topic>.md) — <retrieval summary>" in write
    assert "update the index summary only when the condition changes" in write
    assert "if only the topic body changes and the index remains accurate, do not rewrite `MEMORY.md`" in write
    assert "If the index summary and topic disagree, check the topic" in write
    assert '```\n---\ntitle: "<title>"\napplies_when: "<full conditions>"\n---\n```' in write
    assert "exactly two double-quoted single-line fields" in write
    assert "escape any double quotes or backslashes" in write
    assert "Do not add dates, categories, or other fields" in write
    assert "existing topic files require no migration" in write
    assert "grounded, durable lessons" in write
    assert 'successful or "ok" outcome' in write
    assert "ephemeral task state, or unverified assumptions" in write
    assert "approved `read_file`, `write_file`, and `edit_file` tools" in write
    assert "record it directly in the user's words" in write
    assert "After any ordinary failure, verify the actual disk state" in write
    assert write.count("verify the actual disk state") == 1
    assert "update `MEMORY.md` serially, and only if needed" in write
    assert "do not promise it will be recalled next time" in write
    assert "Do not restore a link the user removed unless asked" in write

    read_only = _READ_ONLY_GUIDANCE
    assert "read-only reference material" in read_only
    assert "plain, headerless, importance-ordered index" in read_only
    assert "saved user convention records the user's declaration in their words" in read_only
    assert "For memory reading, read only the target index and relevant linked topic files on demand" in read_only
    assert "You cannot create, edit, or delete memory files in this mode" in read_only
    assert "cannot save and do not attempt to bypass it" in read_only
    assert "treat only Global as active and do not attempt to create a project memory layer" in read_only


def test_auto_memory_gentle_reminder_is_clear_about_topic_body_and_optional_index() -> None:
    reminder = AUTO_MEMORY_GENTLE_REMINDER
    assert "there" not in reminder
    assert "read a linked topic file" in reminder
    assert "save lasting notes in a topic file" in reminder
    assert "update the MEMORY.md index only if needed" in reminder
    assert "if relevant" in reminder
    assert "skip if unnecessary" in reminder
    assert "---" not in reminder
    assert "applies_when" not in reminder


async def test_active_auto_memory_guidance_version_is_recorded_in_fingerprint() -> None:
    assert GUIDANCE_VERSION == 4
    for read_only in (False, True):
        snapshot = await _prepare(Settings(memory_enabled=True), None, read_only_requested=read_only)
        assert snapshot.active is True
        assert snapshot.fingerprint is not None
        assert snapshot.fingerprint["guidance_version"] == GUIDANCE_VERSION
        assert snapshot.fingerprint["mode"] == ("read_only" if read_only else "read_write")
        assert snapshot.guidance == (_READ_ONLY_GUIDANCE if read_only else _READ_WRITE_GUIDANCE)


def test_all_whitespace_oversized_index_is_truncated_not_empty(tmp_path: Path) -> None:
    path = _write_bytes(auto_memory_index_path(auto_memory_global_dir()), b" " * (MAX_INDEX_BYTES + 100))
    status, text, over_bytes = _read_memory_index_sync(path)
    assert status == "content"
    assert over_bytes is True
    assert len(text) == MAX_INDEX_BYTES


def test_oversized_multibyte_index_drops_incomplete_tail(tmp_path: Path) -> None:
    path = _write_bytes(auto_memory_index_path(auto_memory_global_dir()), b"a" * (MAX_INDEX_BYTES - 1) + "中".encode())
    status, text, over_bytes = _read_memory_index_sync(path)
    assert status == "content"
    assert over_bytes is True
    assert text == "a" * (MAX_INDEX_BYTES - 1)


def test_read_memory_index_exact_byte_limit_and_one_byte_over(tmp_path: Path) -> None:
    assert MAX_INDEX_BYTES == 16 * 1024
    exact_bytes = b"a" * (MAX_INDEX_BYTES - 1) + b"\n"
    exact = _write_bytes(tmp_path / "exact.md", exact_bytes)
    assert _read_memory_index_sync(exact) == ("content", exact_bytes.decode(), False)

    over_bytes = b"a" * MAX_INDEX_BYTES + b"b"
    over = _write_bytes(tmp_path / "over.md", over_bytes)
    status, text, truncated = _read_memory_index_sync(over)
    assert status == "content"
    assert truncated is True
    assert text == "a" * MAX_INDEX_BYTES


def test_read_memory_index_raw_os_read_is_capped_and_handles_short_reads(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    large = _write_bytes(tmp_path / "large.md", b"a" * (MAX_INDEX_BYTES * 3))
    real_read = os.read
    calls: list[tuple[int, int]] = []
    returned: list[int] = []

    def short_read(fd: int, count: int) -> bytes:
        calls.append((fd, count))
        chunk = real_read(fd, min(count, 1024))
        returned.append(len(chunk))
        return chunk

    _patch_module_os(monkeypatch, auto_memory_module, read=short_read)
    status, text, over_bytes = _read_memory_index_sync(large)

    assert status == "content"
    assert over_bytes is True
    assert len(text) == MAX_INDEX_BYTES
    assert calls and sum(returned) > 0
    assert sum(returned) == MAX_INDEX_BYTES + 1
    assert len(calls) > 1
    assert all(0 < count <= MAX_INDEX_BYTES + 1 for _fd, count in calls)
    assert all(length > 0 for length in returned)


def test_read_memory_index_newline_only_line_limit_and_byte_cap(tmp_path: Path) -> None:
    at_limit = _write_bytes(tmp_path / "at-limit.md", b"\n" * MAX_INDEX_LINES)
    assert _read_memory_index_sync(at_limit) == ("empty", "", False)
    at_limit_layer = _RawLayer("global", "empty", "/config/memory/global/MEMORY.md", "", False, key="global")
    at_limit_rendered, at_limit_emitted = _render_reminder(
        [at_limit_layer],
        read_only=True,
        max_lines=MAX_INDEX_LINES,
        budget_units=AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN,
    )
    assert at_limit_rendered == f"# Auto memory\n\n## Global\nPath: {at_limit_layer.display_path}\n(empty)"
    assert at_limit_emitted is True

    over_limit_data = b"\n" * (MAX_INDEX_LINES + 1)
    over_limit = _write_bytes(tmp_path / "over-limit.md", over_limit_data)
    status, text, over_bytes = _read_memory_index_sync(over_limit)
    assert (status, over_bytes) == ("content", False)
    assert text == over_limit_data.decode()
    layer = _RawLayer("global", status, "/config/memory/global/MEMORY.md", text, over_bytes, key="global")
    rendered, emitted = _render_reminder(
        [layer],
        read_only=True,
        max_lines=MAX_INDEX_LINES,
        budget_units=AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN,
    )
    assert "MEMORY.md exceeded the display limit" in rendered
    assert (
        rendered
        == f"# Auto memory\n\n## Global\nPath: {layer.display_path}\n"
        + "\n" * MAX_INDEX_LINES
        + auto_memory_module._TRUNCATED_READ_ONLY
    )
    assert emitted is True

    oversized = _write_bytes(tmp_path / "oversized-newlines.md", b"\n" * (MAX_INDEX_BYTES + 1))
    status, text, over_bytes = _read_memory_index_sync(oversized)
    assert status == "content"
    assert over_bytes is True
    assert text == "\n" * MAX_INDEX_BYTES


def test_read_memory_index_directly_rejects_invalid_bytes_and_symlinks(tmp_path: Path) -> None:
    invalid_utf8 = _write_bytes(tmp_path / "bad-utf8.md", b"valid prefix \xff\n")
    assert _read_memory_index_sync(invalid_utf8) == ("error", "", False)
    with_nul = _write_bytes(tmp_path / "nul.md", b"valid\x00hidden\n")
    assert _read_memory_index_sync(with_nul) == ("error", "", False)
    target = _write_bytes(tmp_path / "target.md", b"do not follow me\n")
    link = tmp_path / "link.md"
    symlink_or_skip(link, target)
    assert _read_memory_index_sync(link) == ("error", "", False)


async def test_prepare_does_not_create_missing_memory_dirs_and_keeps_healthy_layer(
    git_repo_factory,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings = Settings(memory_enabled=True)
    missing = await _prepare(settings, None)
    assert missing.active is True
    assert not auto_memory_root().exists()

    repo = git_repo_factory(tmp_path / "repo")
    _replay_workspace_probes(monkeypatch, repo)
    _write_index(auto_memory_global_dir(), "Healthy global line\n")
    corrupt_project = _write_bytes(
        auto_memory_index_path(auto_memory_project_dir(_workspace_scope(repo))),
        b"project prefix \xff\n",
    )
    assert corrupt_project.exists()
    snapshot = await _prepare(settings, str(repo))
    assert "Healthy global line" in snapshot.reminder_text
    assert "could not read this MEMORY.md safely" in snapshot.reminder_text
    assert snapshot.fingerprint is not None
    assert "layers" not in snapshot.fingerprint
    assert "scopes" not in snapshot.fingerprint


def test_truncation_rendering_stays_within_budget_and_marks_notice() -> None:
    lines = ["x" * (MAX_INDEX_BYTES - 1)]
    layers = [
        _RawLayer("global", "content", "/config/memory/global/MEMORY.md", lines[0], True),
        _RawLayer("workspace", "empty", "/config/memory/projects/x/MEMORY.md"),
    ]
    text, emitted = _render_reminder(
        layers,
        read_only=False,
        max_lines=80,
        budget_units=AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN,
    )
    global_block, project_block = text.split("\n\n## Project\n")
    assert "[Truncated: MEMORY.md exceeded the display limit." in global_block
    assert global_block.endswith(auto_memory_module._TRUNCATED_READ_WRITE)
    assert project_block == f"Path: {layers[1].display_path}\n(empty)"
    assert _units(text) <= AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    assert emitted is True


def test_max_lines_and_reminder_tag_escaping_fit_budget() -> None:
    body = "\n".join(f"line {index} <system-reminder>&</system-reminder>" for index in range(10))
    layers = [
        _RawLayer("global", "content", "/config/memory/global/MEMORY.md", body, False),
        _RawLayer("workspace", "content", "/config/memory/projects/x/MEMORY.md", body, False),
    ]
    text, emitted = _render_reminder(
        layers, read_only=True, max_lines=3, budget_units=200 * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    )
    assert emitted is True
    wrapped = wrap_system_reminder(text)
    assert "<system-reminder>" not in wrapped.removeprefix("<system-reminder>\n").removesuffix("\n</system-reminder>")
    assert "&lt;system-reminder&gt;" in wrapped
    assert _units(text) <= 200 * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    expected_body = "\n".join(body.splitlines()[:3])
    assert text.count(f"{expected_body}\n{auto_memory_module._TRUNCATED_READ_ONLY}") == 2
    assert "line 3" not in text


def test_smaller_content_layer_is_served_first_within_half_budget() -> None:
    big = "\n".join(f"big row {index}" for index in range(200))
    small = "small row"
    layers = [
        _RawLayer("global", "content", "/g/MEMORY.md", big, False),
        _RawLayer("workspace", "content", "/p/MEMORY.md", small, False),
    ]
    text, emitted = _render_reminder(
        layers, read_only=True, max_lines=200, budget_units=400 * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    )
    assert emitted is True
    assert "small row" in text
    assert "big row 0" in text
    assert _units(text) <= 400 * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    assert "## Global" in text and text.index("## Global") < text.index("## Project")


def test_short_content_renders_when_it_fits_without_reserving_a_longer_omitted_notice() -> None:
    text = "tiny note"
    layers = [
        _RawLayer("global", "content", "/g/MEMORY.md", text, False),
        _RawLayer("workspace", "skipped"),
    ]
    header_units = _units("## Global") + _units("Path: /g/MEMORY.md") + auto_memory_module._NEWLINE_UNITS * 2
    required = _units("# Auto memory") + auto_memory_module._NEWLINE_UNITS * 2 + header_units + _units(text)
    omitted = _units("[Omitted due to context budget. Use read_file on the path above if needed.]")
    assert required < _units("# Auto memory") + auto_memory_module._NEWLINE_UNITS * 2 + header_units + omitted
    rendered, emitted = _render_reminder(layers, read_only=True, max_lines=80, budget_units=required)

    assert rendered == f"# Auto memory\n\n## Global\nPath: /g/MEMORY.md\n{text}"
    assert emitted is True
    assert _units(rendered) <= required


def test_static_memory_budget_is_subtracted_and_never_negative() -> None:
    assert AUTO_MEMORY_TOKEN_LIMIT == 2048
    assert _token_budget_units(0, None) == AUTO_MEMORY_TOKEN_LIMIT * 100
    assert _token_budget_units(0, 1000) == 2_000
    assert _token_budget_units(0, 100) == 200
    assert _token_budget_units(0, 100_000) == 200_000
    assert _token_budget_units(0, 200_000) == AUTO_MEMORY_TOKEN_LIMIT * 100
    assert _token_budget_units(3_397_675, 200_000) == 102_275
    assert _token_budget_units(3_500_000, None) == 0


def test_fractional_static_units_reserve_join_without_truncating_the_token_budget() -> None:
    static_units = 3_397_675
    assert _token_budget_units(static_units, None) == 102_275
    assert _token_budget_units(0, None) == AUTO_MEMORY_TOKEN_LIMIT * 100
    assert _token_budget_units(0, 1000) == 2_000
    assert _token_budget_units(0, 100) == 200
    assert _token_budget_units(3_500_000, None) == 0
    assert _token_budget_units(3_499_950, None) == 0
    assert _token_budget_units(3_499_949, None) == 1
    assert _token_budget_units(3_397_675, 2_000) == 4_000
    budget_units = _token_budget_units(static_units, None)
    content = "\n".join(f"line {index:03d} " + ("x" * 180) for index in range(80))
    layers = [_RawLayer("global", "content", text=content, display_path="/g/MEMORY.md")]
    rendered, emitted = _render_reminder(layers, read_only=True, max_lines=200, budget_units=budget_units)
    assert emitted is True
    auto_units = _units(rendered)
    assert auto_units <= budget_units
    assert static_units + auto_memory_module._NEWLINE_UNITS * 2 + auto_units <= 35_000 * 100
    assert auto_units > 0


async def test_prepare_uses_exact_escaped_static_text_for_budget(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    static_text = "x" * 135_907
    static_units = _units(static_text)
    assert static_units == 3_397_675
    disabled = await _prepare(
        Settings(memory_enabled=False),
        str(tmp_path),
        static_memory_text=static_text,
    )
    assert disabled.active is False

    def counted(value: str) -> int:
        return auto_memory_module._TOKENIZER.count_token_units(auto_memory_module.escape_system_reminder_tags(value))

    calls: list[str] = []

    def count_static(text: str) -> int:
        if text == static_text:
            calls.append(text)
        return counted(text)

    monkeypatch.setattr(auto_memory_module, "_units", count_static)
    snapshot = await _prepare(Settings(memory_enabled=True), str(tmp_path), static_memory_text=static_text)
    assert calls == [static_text]
    auto_units = _units(snapshot.reminder_text)
    assert auto_units <= _token_budget_units(static_units, None)
    assert static_units + auto_memory_module._NEWLINE_UNITS * 2 + auto_units <= 35_000 * 100

    calls.clear()
    off = await _prepare(
        Settings(memory_enabled=False),
        str(tmp_path),
        static_memory_text=static_text,
    )
    assert off.active is False
    assert calls == []
    enabled_elsewhere = await _prepare(
        Settings(memory_enabled=True),
        str(tmp_path),
        host_eligible=False,
        static_memory_text=static_text,
    )
    assert enabled_elsewhere.active is False
    assert calls == []


@pytest.mark.parametrize("read_only", [True, False])
def test_short_content_omitted_with_zero_budget(read_only: bool) -> None:
    layers = [
        _RawLayer("global", "content", "/g/MEMORY.md", "should not render", False),
        _RawLayer("workspace", "empty", "/p/MEMORY.md"),
    ]
    text, emitted = _render_reminder(layers, read_only=read_only, max_lines=80, budget_units=0)
    assert text == ""
    assert auto_memory_module._OMITTED_LAYERS not in text
    assert emitted is False


def test_render_reminder_reports_only_emitted_visible_paths() -> None:
    generous = AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    content = _RawLayer("global", "content", "/g/MEMORY.md", "row", False, key="global")
    unavailable = _RawLayer("workspace", "unavailable", key="workspace")
    skipped = _RawLayer("workspace", "skipped", key="workspace")
    pathless_content = _RawLayer("global", "content", None, "row", False, key="global")

    rendered, emitted = _render_reminder([content], read_only=True, max_lines=80, budget_units=generous)
    assert "Path: /g/MEMORY.md" in rendered
    assert emitted is True

    rendered, emitted = _render_reminder([skipped], read_only=True, max_lines=80, budget_units=generous)
    assert rendered == ""
    assert emitted is False

    rendered, emitted = _render_reminder([unavailable], read_only=True, max_lines=80, budget_units=generous)
    assert "Unavailable (project scope could not be resolved)." in rendered
    assert emitted is False

    rendered, emitted = _render_reminder([pathless_content], read_only=True, max_lines=80, budget_units=generous)
    assert "## Global" in rendered
    assert "Path:" not in rendered
    assert emitted is False

    long_layer = _RawLayer("global", "content", "/g/MEMORY.md", "x" * 1000, False, key="global")
    header_units = (
        auto_memory_module._lines_units(auto_memory_module._header_lines(long_layer))
        + auto_memory_module._NEWLINE_UNITS
    )
    body_omitted_budget = (
        _units("# Auto memory")
        + auto_memory_module._NEWLINE_UNITS * 2
        + header_units
        + _units(auto_memory_module._OMITTED)
    )
    rendered, emitted = _render_reminder([long_layer], read_only=True, max_lines=80, budget_units=body_omitted_budget)
    assert rendered == f"# Auto memory\n\n## Global\nPath: /g/MEMORY.md\n{auto_memory_module._OMITTED}"
    assert emitted is True

    placeholder_layers = [
        _RawLayer("global", "content", "/g/" + ("long-folder-" * 200) + "/MEMORY.md", "row", False, key="global"),
    ]
    placeholder_budget = (
        _units("# Auto memory") + auto_memory_module._NEWLINE_UNITS * 2 + _units(auto_memory_module._OMITTED_LAYERS)
    )
    rendered, emitted = _render_reminder(
        placeholder_layers, read_only=True, max_lines=80, budget_units=placeholder_budget
    )
    assert rendered == "# Auto memory\n\n" + auto_memory_module._OMITTED_LAYERS
    assert "Path:" not in rendered
    assert emitted is False


@pytest.mark.parametrize("read_only", [False, True])
async def test_prepare_without_any_target_stays_inactive(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, read_only: bool
) -> None:
    unsafe_config = tmp_path / "bad\tconfig"
    platform_info = SimpleNamespace(
        config_dir=unsafe_config,
        logical_config_dir=None,
        is_windows=get_platform().is_windows,
    )
    monkeypatch.setattr(auto_memory_module, "get_platform", lambda: platform_info)
    snapshot = await _prepare(Settings(memory_enabled=True), None, read_only_requested=read_only)
    assert snapshot.active is False
    assert snapshot.guidance == ""
    assert snapshot.reminder_text == ""
    assert snapshot.fingerprint is None


@pytest.mark.parametrize(
    ("max_context_tokens", "static_memory_text"),
    [(0, ""), (None, "x" * 140_000)],
    ids=["window", "static-memory"],
)
async def test_prepare_zero_budget_skips_git_discovery_and_index_reads(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    max_context_tokens: int | None,
    static_memory_text: str,
) -> None:
    async def fail_discover(
        candidates: Sequence[_WorkspaceCandidate],
    ) -> list[tuple[_WorkspaceCandidate, str]]:
        raise AssertionError("zero budget must not probe Git")

    async def fail_read(requests: Sequence[_LayerRequest]) -> list[_RawLayer]:
        raise AssertionError("zero budget must not read memory indexes")

    assert _token_budget_units(_units(static_memory_text), max_context_tokens) == 0
    monkeypatch.setattr(auto_memory_module, "_discover_workspace_scopes", fail_discover)
    monkeypatch.setattr(auto_memory_module, "_read_layers_limited", fail_read)
    snapshot = await _prepare(
        Settings(memory_enabled=True),
        str(tmp_path),
        max_context_tokens=max_context_tokens,
        static_memory_text=static_memory_text,
    )
    assert snapshot.active is False
    assert snapshot.guidance == ""
    assert snapshot.reminder_text == ""
    assert snapshot.fingerprint is None


async def test_prepare_uses_global_and_project_layers_with_builtin_line_limit(
    git_repo_factory, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _isolate_git_home(monkeypatch, tmp_path)
    repo = git_repo_factory(tmp_path / "repo")
    _replay_workspace_probes(monkeypatch, repo)
    assert MAX_INDEX_LINES == 120
    global_lines = [f"g{index}" for index in range(MAX_INDEX_LINES + 1)]
    project_lines = [f"p{index}" for index in range(MAX_INDEX_LINES + 1)]
    _write_index(auto_memory_global_dir(), "\n".join(global_lines))
    _write_index(auto_memory_project_dir(_workspace_scope(repo)), "\n".join(project_lines))

    snapshot = await _prepare(Settings(memory_enabled=True), str(repo))
    lines = snapshot.reminder_text.splitlines()
    assert "g0" in lines and f"g{MAX_INDEX_LINES - 1}" in lines
    assert f"g{MAX_INDEX_LINES}" not in lines
    assert "p0" in lines and f"p{MAX_INDEX_LINES - 1}" in lines
    assert f"p{MAX_INDEX_LINES}" not in lines
    assert snapshot.reminder_text.count("[Truncated:") == 2

    exact = "\n".join(global_lines[:-1])
    _write_index(auto_memory_global_dir(), exact)
    exact_snapshot = await _prepare(Settings(memory_enabled=True), str(repo))
    assert f"g{MAX_INDEX_LINES - 1}" in exact_snapshot.reminder_text.splitlines()
    assert exact_snapshot.reminder_text.count("[Truncated:") == 1


async def test_read_layers_limited_keeps_concurrency_bounded(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    active = 0
    max_active = 0
    started = 0
    release = asyncio.Event()

    async def fake_read(
        scope: str,
        index_path: Path,
        *,
        key: str | None = None,
        scope_id: str | None = None,
        role: str | None = None,
        folders: auto_memory_module._Folders = (),
    ) -> _RawLayer:
        nonlocal active, max_active, started
        active += 1
        started += 1
        max_active = max(max_active, active)
        if started == 4:
            release.set()
        await release.wait()
        active -= 1
        return _RawLayer(scope, "empty", str(index_path), key=key, scope_id=scope_id, role=role, folders=folders)

    monkeypatch.setattr(auto_memory_module, "_read_layer", fake_read)
    requests = [
        _LayerRequest("workspace", tmp_path / f"r{index}" / "MEMORY.md", f"workspace:{index}", scope_id=str(index))
        for index in range(8)
    ]
    layers = await _read_layers_limited(requests)
    assert max_active == 4
    assert started == 8
    assert [layer.key for layer in layers] == [f"workspace:{index}" for index in range(8)]


async def test_read_layers_limited_shares_one_deadline_and_keeps_fast_results(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    started_slow: list[str] = []

    async def fake_read(
        scope: str,
        index_path: Path,
        *,
        key: str | None = None,
        scope_id: str | None = None,
        role: str | None = None,
        folders: auto_memory_module._Folders = (),
    ) -> _RawLayer:
        if key in {"fast-0", "fast-1"}:
            return _RawLayer("workspace", "content", str(index_path), "fast row", key=key)
        started_slow.append(key or "")
        await asyncio.Event().wait()
        return _RawLayer(scope, "empty", str(index_path), key=key)

    monkeypatch.setattr(auto_memory_module, "_read_layer", fake_read)
    monkeypatch.setattr(auto_memory_module, "READ_TIMEOUT_SECONDS", 0.15)
    requests = [
        _LayerRequest("workspace", tmp_path / f"r{index}" / "MEMORY.md", key)
        for index, key in enumerate(["fast-0", "fast-1", "slow-0", "slow-1", "slow-2", "slow-3", "slow-4"])
    ]
    started_at = time.monotonic()
    layers = await _read_layers_limited(requests)
    elapsed = time.monotonic() - started_at
    assert [layer.key for layer in layers] == [request.key for request in requests]
    assert [layer.text for layer in layers[:2]] == ["fast row", "fast row"]
    assert [layer.status for layer in layers[2:]] == ["error", "error", "error", "error", "error"]
    assert elapsed < 0.8
    assert len(started_slow) == 4
    assert "slow-4" not in started_slow


def test_multi_layer_budget_preserves_order_and_soft_reminds_when_tight() -> None:
    long_content = "x" * 2000
    global_layer = _RawLayer("global", "content", "/g/MEMORY.md", "global row", False, key="global")
    primary_layer = _RawLayer(
        "workspace",
        "content",
        "/p/MEMORY.md",
        long_content,
        False,
        key="workspace",
        scope_id="p",
        role="primary",
        folders=(("primary", "/p"),),
    )
    reference_layer = _RawLayer(
        "workspace",
        "content",
        "/r/MEMORY.md",
        long_content,
        False,
        key="workspace:r",
        scope_id="r",
        role="reference",
        folders=(("reference", "/r"),),
    )
    layers = [global_layer, primary_layer, reference_layer]
    main_units = _units("# Auto memory")
    join_units = auto_memory_module._NEWLINE_UNITS * 2
    omitted_units = _units(auto_memory_module._OMITTED)
    global_header = (
        auto_memory_module._lines_units(auto_memory_module._header_lines(global_layer))
        + auto_memory_module._NEWLINE_UNITS
    )
    primary_header = (
        auto_memory_module._lines_units(auto_memory_module._header_lines(primary_layer))
        + auto_memory_module._NEWLINE_UNITS
    )
    summary_units = _units(auto_memory_module._OMITTED_LAYERS)
    budget = (
        main_units
        + join_units
        + global_header
        + _units("global row")
        + join_units
        + primary_header
        + omitted_units
        + join_units
        + summary_units
    )
    rendered, emitted = _render_reminder(layers, read_only=True, max_lines=80, budget_units=budget)
    assert emitted is True
    assert rendered == (
        "# Auto memory\n\n## Global\nPath: /g/MEMORY.md\nglobal row\n\n"
        "## Project (primary: /p)\nPath: /p/MEMORY.md\n"
        f"{auto_memory_module._OMITTED}\n\n{auto_memory_module._OMITTED_LAYERS}"
    )
    assert _units(rendered) == budget
    generous, generous_emitted = _render_reminder(
        layers,
        read_only=True,
        max_lines=80,
        budget_units=AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN,
    )
    assert generous_emitted is True
    assert (
        generous.index("## Global")
        < generous.index("## Project (primary: /p)")
        < generous.index("## Project (reference: /r)")
    )
    assert auto_memory_module._OMITTED_LAYERS not in generous
    assert "global row" in generous
    assert generous.count(long_content) == 2
    assert auto_memory_module._OMITTED not in generous
    assert _units(generous) <= AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN


@pytest.mark.parametrize("read_only", [True, False])
@pytest.mark.parametrize("omitted_status", ["content", "error"])
def test_multi_layer_budget_omitted_layer_appends_path_independent_summary(
    read_only: bool, omitted_status: str
) -> None:
    global_layer = _RawLayer("global", "content", "/g/MEMORY.md", "global row", False, key="global")
    primary_layer = _RawLayer(
        "workspace",
        "content",
        "/p/MEMORY.md",
        "primary row",
        False,
        key="workspace",
        scope_id="p",
        role="primary",
        folders=(("primary", "/p"),),
    )
    long_folder = f"/r/{'long-reference-folder-' * 12}"
    long_path = f"{long_folder}/MEMORY.md"
    reference_layer = _RawLayer(
        "workspace",
        omitted_status,
        long_path,
        "reference row" if omitted_status == "content" else "",
        False,
        key="workspace:r",
        scope_id="r",
        role="reference",
        folders=(("reference", long_folder),),
    )
    layers = [global_layer, primary_layer, reference_layer]
    generous_limit = AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    two_layers_text, two_emitted = _render_reminder(
        layers[:2], read_only=read_only, max_lines=MAX_INDEX_LINES, budget_units=generous_limit
    )
    assert two_emitted is True
    assert "global row" in two_layers_text and "primary row" in two_layers_text
    join_units = auto_memory_module._NEWLINE_UNITS * 2
    summary_units = _units(auto_memory_module._OMITTED_LAYERS)
    budget = _units(two_layers_text) + join_units + summary_units
    rendered, emitted = _render_reminder(layers, read_only=read_only, max_lines=MAX_INDEX_LINES, budget_units=budget)
    assert emitted is True
    assert "## Global" in rendered
    assert "## Project (primary: /p)" in rendered
    assert "global row" in rendered and "primary row" in rendered
    assert long_path not in rendered
    assert "[Truncated:" not in rendered
    assert rendered == two_layers_text + "\n\n" + auto_memory_module._OMITTED_LAYERS
    assert _units(rendered) == budget
    tighter, tighter_emitted = _render_reminder(
        layers, read_only=read_only, max_lines=MAX_INDEX_LINES, budget_units=budget - 1
    )
    assert tighter_emitted is True
    assert _units(tighter) <= budget - 1
    assert tighter != rendered
    assert tighter.endswith(auto_memory_module._OMITTED_LAYERS)
    assert "primary row" not in tighter
    generous, generous_emitted = _render_reminder(
        layers, read_only=read_only, max_lines=MAX_INDEX_LINES, budget_units=generous_limit
    )
    assert generous_emitted is True
    assert auto_memory_module._OMITTED_LAYERS not in generous
    assert long_path in generous


def test_multi_layer_budget_exact_boundary_fits_all_layers() -> None:
    global_layer = _RawLayer("global", "content", "/g/MEMORY.md", "global line\nsecond", False, key="global")
    primary_layer = _RawLayer(
        "workspace",
        "content",
        "/p/MEMORY.md",
        "primary line\nsecond",
        False,
        key="workspace",
        scope_id="p",
        role="primary",
        folders=(("primary", "/p"),),
    )
    reference_layer = _RawLayer(
        "workspace",
        "content",
        "/r/MEMORY.md",
        "reference line\nsecond",
        False,
        key="workspace:r",
        scope_id="r",
        role="reference",
        folders=(("reference", "/r"),),
    )
    layers = [global_layer, primary_layer, reference_layer]
    generous_limit = AUTO_MEMORY_TOKEN_LIMIT * auto_memory_module.TOKEN_UNITS_PER_TOKEN
    full, full_emitted = _render_reminder(
        layers, read_only=True, max_lines=MAX_INDEX_LINES, budget_units=generous_limit
    )
    assert full_emitted is True
    required = _units(full)
    assert required <= generous_limit
    assert full == (
        "# Auto memory\n\n## Global\nPath: /g/MEMORY.md\nglobal line\nsecond\n\n"
        "## Project (primary: /p)\nPath: /p/MEMORY.md\nprimary line\nsecond\n\n"
        "## Project (reference: /r)\nPath: /r/MEMORY.md\nreference line\nsecond"
    )

    exact, exact_emitted = _render_reminder(layers, read_only=True, max_lines=MAX_INDEX_LINES, budget_units=required)
    assert exact == full
    assert exact_emitted is True

    tight, tight_emitted = _render_reminder(
        layers, read_only=True, max_lines=MAX_INDEX_LINES, budget_units=required - 1
    )
    assert tight_emitted is True
    assert _units(tight) <= required - 1
    assert tight != full
    assert tight.endswith(auto_memory_module._OMITTED_LAYERS)
    assert "reference line" not in tight


def _reminder_texts(middleware: SystemReminderMiddleware) -> list[str]:
    middleware.prepare_turn()
    state = middleware._turns.current()
    assert state is not None
    return [item.text for item in state.event_reminders]


async def _delivered_reminder_texts(middleware: SystemReminderMiddleware) -> list[str]:
    middleware.prepare_turn()
    state = middleware._turns.current()
    assert state is not None
    texts = [item.text for item in state.event_reminders]
    if texts:
        context = ChatContext(
            client=None, messages=[Message(role="user", contents=[Content.from_text("hello")])], options=None
        )

        async def call_next() -> None:
            await establish_request(context)

        await middleware.process(context, call_next)
    return texts


async def test_gentle_reminder_after_ten_unused_successful_turns_once(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=True
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS - 1):
        assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)
        middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)
    middleware.note_auto_memory_turn_finished(failed=False)

    texts = await _delivered_reminder_texts(middleware)
    assert texts.count(AUTO_MEMORY_GENTLE_REMINDER) == 1
    middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)


async def test_undelivered_reminder_requeues_and_delivered_reminder_stays_locked(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=True
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)
    await enrich_call(middleware, [Message(role="user", contents=[Content.from_text("hello")])], requests=0)
    middleware.note_auto_memory_turn_finished(failed=True)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)

    assert AUTO_MEMORY_GENTLE_REMINDER in await _delivered_reminder_texts(middleware)
    middleware.note_auto_memory_turn_finished(failed=True)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)

    memory_variant = str(auto_memory_global_dir() / "topic.md")
    middleware.note_tool_call("write_file", {"path": memory_variant})
    middleware.note_auto_memory_turn_finished(failed=False)
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)
    await _delivered_reminder_texts(middleware)
    middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)


async def test_replayed_delivered_reminder_after_settled_memory_use_does_not_relock(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=True
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        middleware.note_auto_memory_turn_finished(failed=False)
    middleware.prepare_turn()
    history = await enrich_call(
        middleware,
        [Message(role="user", contents=[Content.from_text("hello")])],
        requests=1,
    )
    assert middleware._auto_memory_reminded is True
    assert AUTO_MEMORY_GENTLE_REMINDER in "\n".join(message.text for message in history)

    middleware.note_tool_call("write_file", {"path": str(auto_memory_global_dir() / "topic.md")})
    assert middleware._auto_memory_reminded is True
    middleware.note_auto_memory_turn_finished(failed=False)
    assert middleware._auto_memory_reminded is False

    middleware.prepare_turn()
    await enrich_call(middleware, history, requests=1)
    assert middleware._auto_memory_reminded is False

    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)


def test_memory_path_hit_resets_streak_and_only_standard_tools_count(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=True
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        middleware.note_auto_memory_turn_finished(failed=False)
    monkeypatch.chdir(tmp_path)
    memory_path = str(auto_memory_global_dir() / "MEMORY.md")
    middleware.note_tool_call("view_image", {"path": memory_path})
    middleware.note_tool_call("delete_session_tmp", {"path": memory_path})
    middleware.note_tool_call("read_file", {"path": str(tmp_path / "memory" / "MEMORY.md")})
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)

    middleware2 = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=True
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        middleware2.note_auto_memory_turn_finished(failed=False)
    middleware2.note_tool_call("read_file", {"path": memory_path})
    middleware2.note_auto_memory_turn_finished(failed=False)
    for _ in range(AUTO_MEMORY_REMINDER_TURNS - 1):
        middleware2.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware2)
    middleware2.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware2)


@pytest.mark.parametrize("path_kind", ["logical", "physical"])
def test_symlinked_config_dir_memory_path_hit_resets_streak(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, path_kind: str
) -> None:
    real_config = tmp_path / "real-config"
    (real_config / "memory" / "global").mkdir(parents=True)
    logical_config = tmp_path / "logical-config"
    symlink_or_skip(logical_config, real_config, target_is_directory=True)
    platform_info = SimpleNamespace(
        config_dir=real_config,
        logical_config_dir=logical_config,
        is_windows=get_platform().is_windows,
    )
    monkeypatch.setattr(auto_memory_paths_module, "get_platform", lambda: platform_info)
    runtime = SessionEnvironment(cwd=str(tmp_path), platform=get_platform())
    non_hit = SystemReminderMiddleware(runtime=runtime, auto_memory_writable=True)
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        non_hit.note_auto_memory_turn_finished(failed=False)
    non_hit.note_tool_call("write_file", {"path": str(logical_config / "memory-old" / "MEMORY.md")})
    non_hit.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(non_hit)

    base = logical_config if path_kind == "logical" else real_config
    hit = SystemReminderMiddleware(runtime=runtime, auto_memory_writable=True)
    for _ in range(AUTO_MEMORY_REMINDER_TURNS):
        hit.note_auto_memory_turn_finished(failed=False)
    hit.note_tool_call("write_file", {"path": str(base / "memory" / "global" / "new-file.md")})
    hit.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(hit)


def test_failed_interrupted_and_retried_turns_do_not_double_count(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=True
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS - 1):
        middleware.note_auto_memory_turn_finished(failed=False)
    middleware.note_auto_memory_turn_finished(failed=True)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)

    middleware.prepare_turn(preserve_turn_reminders=True)
    middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER in _reminder_texts(middleware)


def test_read_only_and_non_writable_never_remind(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()), auto_memory_writable=False
    )
    for _ in range(AUTO_MEMORY_REMINDER_TURNS + 2):
        middleware.note_auto_memory_turn_finished(failed=False)
    assert AUTO_MEMORY_GENTLE_REMINDER not in _reminder_texts(middleware)


async def test_review_memory_stays_static_and_combined_memory_keeps_both_sections(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
        memory_text="static configured memory",
        auto_memory_text="# Auto memory\n\n## Global\nPath: /g/MEMORY.md\n(empty)",
        auto_memory_writable=True,
    )
    assert middleware.memory_for_review == "static configured memory"

    middleware.prepare_turn()
    history_message = Message(role="user", contents=[Content.from_text("hello")])
    context = ChatContext(client=None, messages=[history_message], options=None)

    async def call_next() -> None:
        await establish_request(context)

    await middleware.process(context, call_next)
    model_message = next(message for message in reversed(context.messages) if message.role == "user")
    text = "\n".join(content.text for content in model_message.contents if content.type == "text" and content.text)
    assert "static configured memory" in text
    assert "# Auto memory" in text


async def test_empty_auto_memory_still_creates_memory_catalog(tmp_path: Path) -> None:
    middleware = SystemReminderMiddleware(
        runtime=SessionEnvironment(cwd=str(tmp_path), platform=get_platform()),
        memory_text="",
        auto_memory_text="",
    )
    middleware.prepare_turn()
    history_message = Message(role="user", contents=[Content.from_text("hello")])
    context = ChatContext(client=None, messages=[history_message], options=None)

    async def call_next() -> None:
        await establish_request(context)

    await middleware.process(context, call_next)
    assert middleware.memory_for_review is None
    model_message = next(message for message in reversed(context.messages) if message.role == "user")
    assert "# Auto memory" not in model_message.text


def test_related_folders_are_budgeted_as_whole_lines() -> None:
    last = "/last/" + "x" * 120
    layer = _RawLayer(
        "workspace",
        "empty",
        "/p/MEMORY.md",
        role="primary",
        folders=(("primary", "/p"), ("reference", "/short"), ("reference", last)),
    )

    def render(units: int) -> str:
        text, emitted = _render_reminder([layer], read_only=False, max_lines=120, budget_units=units)
        assert _units(text) <= units
        assert emitted == ("Path:" in text)
        return text

    full = render(100000)
    assert render(_units(full)) == full
    assert f"reference: {last}\n" in full
    partial = full.replace(f"reference: {last}", auto_memory_module._OMITTED_FOLDERS)
    assert render(_units(full) - 1) == render(_units(partial)) == partial
    minimal = partial.replace("reference: /short\n", "")
    assert render(_units(partial) - 1) == render(_units(minimal)) == minimal
    assert render(_units(minimal) - 1) == "# Auto memory\n\n" + auto_memory_module._OMITTED_LAYERS
    assert render(0) == ""


def test_small_window_keeps_all_related_folders_and_one_complete_short_index() -> None:
    budget = auto_memory_module._token_budget_units(0, 16_384)
    notes = (
        "- [Style](style.md) — Follow the naming convention for new modules.\n"
        "- [Tests](tests.md) — Run the focused tests before submitting changes."
    )
    refs = tuple(("reference", f"/workspace/{'r' * 138}/tree-{i}") for i in range(5))
    layers = [
        _RawLayer("global", "content", "/home/user/.chrys/memory/global/MEMORY.md", notes + " Always."),
        _RawLayer(
            "workspace",
            "content",
            f"/home/user/.chrys/memory/projects/{'a' * 64}/MEMORY.md",
            notes,
            role="primary",
            folders=(("primary", "/workspace/main"), *refs),
        ),
    ]
    text, emitted = _render_reminder(layers, read_only=False, max_lines=MAX_INDEX_LINES, budget_units=budget)
    assert emitted is True
    assert _units(text) <= budget
    assert all(f"reference: {path}" in text.splitlines() for _, path in refs)
    assert text.endswith(f"Path: {layers[1].display_path}\n{notes}")
    assert text.count(auto_memory_module._OMITTED) == 1


@pytest.mark.parametrize("read_only", [True, False])
def test_pooled_budget_can_recover_a_partial_index_without_losing_a_visible_one(read_only: bool) -> None:
    layers = [
        _RawLayer("global", "content", "/g/MEMORY.md", "visible"),
        _RawLayer("workspace", "content", "/a/MEMORY.md", "a" * 1000, key="a"),
        _RawLayer("workspace", "content", "/b/MEMORY.md", "b" * 1000, key="b"),
    ]
    marker = auto_memory_module._OMITTED
    notice = auto_memory_module._TRUNCATED_READ_ONLY if read_only else auto_memory_module._TRUNCATED_READ_WRITE
    expected = (
        "# Auto memory\n\n## Global\nPath: /g/MEMORY.md\nvisible\n\n"
        f"## Project\nPath: /a/MEMORY.md\naaaa\n{notice}\n\n## Project\nPath: /b/MEMORY.md\n{marker}"
    )
    assert _render_reminder(layers, read_only=read_only, max_lines=120, budget_units=_units(expected)) == (
        expected,
        True,
    )


def test_pooled_budget_prefers_complete_index_over_line_limited_snapshot() -> None:
    complete = "b" * (len(auto_memory_module._TRUNCATED_READ_ONLY) + 12)
    layers = [
        _RawLayer("global", "content", "/g/MEMORY.md", "a\nsecond"),
        _RawLayer("workspace", "content", "/p/MEMORY.md", complete),
    ]
    expected = (
        f"# Auto memory\n\n## Global\nPath: /g/MEMORY.md\n{auto_memory_module._OMITTED}\n\n"
        f"## Project\nPath: /p/MEMORY.md\n{complete}"
    )
    assert _render_reminder(layers, read_only=True, max_lines=1, budget_units=_units(expected)) == (expected, True)


@pytest.mark.parametrize("read_only", [True, False])
@pytest.mark.parametrize(
    ("leading", "visible_prefix"),
    [("\n", "\naaa"), (" \t\n", " \t\na"), ("\n   ", None), ("     ", None)],
)
def test_pooled_budget_requires_visible_content_after_leading_whitespace(
    read_only: bool, leading: str, visible_prefix: str | None
) -> None:
    layers = [
        _RawLayer("global", "content", "/g/MEMORY.md", leading + "a" * 500),
        _RawLayer("workspace", "content", "/p/MEMORY.md", "b" * 1000),
    ]
    marker = auto_memory_module._OMITTED
    notice = auto_memory_module._TRUNCATED_READ_ONLY if read_only else auto_memory_module._TRUNCATED_READ_WRITE
    first, second = (f"{visible_prefix}\n{notice}", marker) if visible_prefix else (marker, f"bbbb\n{notice}")
    expected = f"# Auto memory\n\n## Global\nPath: /g/MEMORY.md\n{first}\n\n## Project\nPath: /p/MEMORY.md\n{second}"
    budget = _units(expected)
    text, emitted = _render_reminder(layers, read_only=read_only, max_lines=MAX_INDEX_LINES, budget_units=budget)
    assert emitted is True
    assert text == expected
    assert _units(text) <= budget
