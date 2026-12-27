# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for SessionJsonPanel: border-click clipboard copy and post-remove render safety."""

from __future__ import annotations

import json
import os
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import pytest
from rich.console import Console
from textual.app import App, ComposeResult
from textual.color import Color

from chrys.app.tui.clipboard import wait_for_clipboard
from chrys.app.tui.theme_loader import load_user_themes
from chrys.app.tui.widgets.chat.session_json import SessionJsonPanel
from tests.support.tui_helpers import click_widget
from tests.support.waiting import wait_for


class SessionJsonPanelApp(App):
    def compose(self) -> ComposeResult:
        yield SessionJsonPanel()


async def test_session_json_border_click_copies_to_terminal_and_os_clipboards(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        session_path = "/tmp/chrys/sessions/12345678/session.json"
        copied: list[str] = []
        monkeypatch.setattr("chrys.app.tui.clipboard.clipboard_copy", copied.append)

        panel._session_path = session_path
        click_widget(panel)

        assert pilot.app.clipboard == session_path
        await wait_for_clipboard(pilot.app)
        assert copied == [session_path]


async def test_session_json_render_line_after_remove_returns_blank() -> None:
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)

        await panel.remove()
        await pilot.pause()

        rendered = panel.render_line(0)

    assert rendered.cell_length == 0


@pytest.mark.parametrize("secondary", ["#FF0000", "ansi_red", "hsl(20, 90%, 50%)", "rgba(255, 0, 0, 0.5)"])
async def test_session_json_loads_and_rehighlights_with_user_theme_colors(tmp_path: Path, secondary: str) -> None:
    (tmp_path / "custom.yaml").write_text(f'primary: "#875FAF"\nsecondary: "{secondary}"\n', encoding="utf-8")
    session_file = tmp_path / "session.json"
    session_file.write_text('{"meta":{"session_id":"sample"},"state":{"sample":"readable JSON"}}', encoding="utf-8")
    themes, warnings = load_user_themes(tmp_path)
    assert warnings == []
    app = SessionJsonPanelApp()
    app.register_theme(themes[0])
    app.theme = "custom"

    with patch.object(SessionJsonPanel, "_resolve_session_path", autospec=True, return_value=session_file):
        async with app.run_test() as pilot:
            panel = app.query_one(SessionJsonPanel)
            panel.display = True
            panel.load_session("sample")
            await app.workers.wait_for_complete()

            assert panel._status == ""
            assert "readable JSON" in "\n".join(panel._plain_lines)
            console = Console(force_terminal=False, _environ={})
            assert panel._text_lines[0].get_style_at_offset(console, 1).color == Color.parse(secondary).rich_color

            # A real theme switch must also repaint cached JSON through the
            # rehighlight worker, without requiring the file to be re-opened.
            app.theme = "textual-dark"
            await wait_for(lambda: panel._last_theme_key == (True, "#004578"), pilot=pilot)
            assert panel._text_lines[0].get_style_at_offset(console, 1).color == Color.parse("#004578").rich_color
            app.theme = "custom"
            await wait_for(lambda: panel._last_theme_key == (True, secondary), pilot=pilot)
            assert panel._text_lines[0].get_style_at_offset(console, 1).color == Color.parse(secondary).rich_color


async def test_checkpoint_version_matches_file_opened_after_replacement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "session.json"
    path.write_text('{"meta":{"session_id":"sample"},"state":{"sample":"old"}}', encoding="utf-8")
    replacement = tmp_path / "new.json"
    replacement.write_bytes('{"meta":{"session_id":"sample"},"state":{"sample":"新"}}\r\n'.encode())
    first_read = True
    original_open = Path.open

    def replace_before_open(self, *args, **kwargs):
        nonlocal first_read
        if self == path and first_read:
            first_read = False
            replacement.replace(path)
        return original_open(self, *args, **kwargs)

    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        monkeypatch.setattr(panel, "_resolve_session_path", lambda _session_id: path)
        monkeypatch.setattr(Path, "open", replace_before_open)
        panel.load_session("sample")
        await pilot.app.workers.wait_for_complete()
        assert "新" in panel._formatted_json
        generation = panel._content_generation
        panel.load_session("sample")
        await pilot.app.workers.wait_for_complete()
        assert panel._content_generation == generation

        # Replacing a file can preserve both size and modification time.
        stamp = path.stat().st_mtime_ns
        replacement.write_bytes('{"meta":{"session_id":"sample"},"state":{"sample":"中"}}\r\n'.encode())
        os.utime(replacement, ns=(stamp, stamp))
        replacement.replace(path)
        panel.load_session("sample")
        await pilot.app.workers.wait_for_complete()
        assert "中" in panel._formatted_json

        # The resolved candidate can vanish before the cache checks its signature.
        path.unlink()
        panel.load_session("sample")
        await pilot.app.workers.wait_for_complete()
        assert panel._status == "No session file found."
        assert not panel.session_path and not panel._formatted_json


@pytest.mark.parametrize("grow_during_read", [False, True])
async def test_checkpoint_refuses_oversized_file_before_decoding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, grow_during_read: bool
) -> None:
    from chrys.service.state import store

    path = tmp_path / "session.json"
    with path.open("wb") as stream:
        stream.write(b"\xff")
        if not grow_during_read:
            stream.truncate(16 * 1024 * 1024 + 1)

    reads = []

    @contextmanager
    def watch_read(path):
        with path.open("rb") as stream:
            original_read = stream.read

            def read(size=-1):
                reads.append(size)
                if grow_during_read:
                    with path.open("r+b") as writer:
                        writer.truncate(16 * 1024 * 1024 + 1)
                return original_read(size)

            monkeypatch.setattr(stream, "read", read)
            yield stream

    monkeypatch.setattr(store, "open_binary_read_with_retry", watch_read)
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        monkeypatch.setattr(panel, "_resolve_session_path", lambda _session_id: path)
        panel.load_session("sample")
        await pilot.app.workers.wait_for_complete()
        assert "16 MiB" in panel._status
        assert not panel._formatted_json
        assert reads == ([2] if grow_during_read else [])


@pytest.mark.parametrize("case", ["oversized", "matching", "foreign", "primary"])
async def test_checkpoint_preview_never_migrates_or_reads_legacy_unbounded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    from chrys.service.state import _session_files, store
    from tests.service.state._store_helpers import write_legacy_envelope

    monkeypatch.setattr(store, "resolve_sessions_dir", lambda **_: tmp_path)
    session_id = "12345678-abcd-4111-8222-123456789abc"
    flat = tmp_path / "12345678abcd.json"
    primary = tmp_path / "12345678abcd" / "session.json"
    if case == "oversized":
        with flat.open("wb") as stream:
            stream.truncate(17 * 1024 * 1024)
    else:
        owner = session_id[:-1] + "0" if case == "foreign" else session_id
        write_legacy_envelope(flat, owner, title="old title")
    if case == "primary":
        write_legacy_envelope(primary, session_id, title="folder title")
    monkeypatch.setattr(_session_files, "read_bytes_with_retry", lambda path: pytest.fail(f"unbounded read of {path}"))
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        panel.load_session(session_id)
        await pilot.app.workers.wait_for_complete()
        if case == "oversized":
            assert "16 MiB" in panel._status
        elif case == "foreign":
            assert not panel._formatted_json and panel._status
        else:
            assert ("folder title" if case == "primary" else "old title") in panel._formatted_json
    assert flat.exists()
    assert primary.exists() == (case == "primary")


@pytest.mark.parametrize(
    "state, short_id, flat",
    [(None, False, False), ([], False, False), (None, True, False), ({}, True, True)],
    ids=["null", "array", "legacy-id", "legacy-id-flat"],
)
async def test_preview_rejects_foreign_checkpoint_owners(tmp_path: Path, state, short_id: bool, flat: bool) -> None:
    session_id = "12345678-abcd-4111-8222-123456789abc"
    directory = tmp_path / "12345678abcd"
    directory.mkdir()
    path = directory.with_suffix(".json") if flat else directory / "session.json"
    data = {"meta": {"session_id": session_id[:-1] + "0"}, "state": state}
    path.write_text(json.dumps(data), encoding="utf-8")
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        panel._session_dir_for = lambda _session_id: directory
        panel.load_session(directory.name if short_id else session_id)
        await pilot.app.workers.wait_for_complete()
        assert panel._status == "No session file found."
        assert not panel.session_path and not panel._formatted_json


@pytest.mark.parametrize("meta", [{"title": "missing"}, {"session_id": None}, {"session_id": 123}, {"session_id": ""}])
async def test_primary_preview_requires_an_owner(tmp_path: Path, meta: dict[str, object]) -> None:
    directory = tmp_path / "12345678abcd"
    directory.mkdir()
    path = directory / "session.json"
    path.write_text(json.dumps({"meta": meta, "state": {"title": "private"}}), encoding="utf-8")
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        panel._session_dir_for = lambda _session_id: directory
        panel.load_session("12345678-abcd-4111-8222-123456789abc")
        await pilot.app.workers.wait_for_complete()
        assert panel._status == "No session file found."
        assert not panel.session_path and not panel._formatted_json


async def test_primary_preview_allows_damaged_state_for_the_matching_owner(tmp_path: Path) -> None:
    session_id = "12345678-abcd-4111-8222-123456789abc"
    directory = tmp_path / "12345678abcd"
    directory.mkdir()
    path = directory / "session.json"
    data = {"meta": {"session_id": session_id.replace("-", "")}, "state": None}
    path.write_text(json.dumps(data), encoding="utf-8")
    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        panel._session_dir_for = lambda _session_id: directory
        panel.load_session(session_id)
        await pilot.app.workers.wait_for_complete()
        assert panel.session_path == str(path)
        assert json.loads(panel._formatted_json) == data


@pytest.mark.parametrize("error", [PermissionError, OSError])
async def test_primary_stat_error_never_opens_a_legacy_checkpoint(tmp_path: Path, error: type[OSError]) -> None:
    from tests.service.state._store_helpers import write_legacy_envelope

    session_id = "12345678-abcd-4111-8222-123456789abc"
    directory = tmp_path / "12345678abcd"
    primary = write_legacy_envelope(directory / "session.json", session_id, title="current")
    write_legacy_envelope(directory.with_suffix(".json"), session_id, title="stale")
    original_stat = os.stat

    def stat(path, *, dir_fd=None, follow_symlinks=True):
        if path == primary:
            raise error("Cannot inspect primary")
        return original_stat(path, dir_fd=dir_fd, follow_symlinks=follow_symlinks)

    async with SessionJsonPanelApp().run_test() as pilot:
        panel = pilot.app.query_one(SessionJsonPanel)
        panel.display = True
        panel._session_dir_for = lambda _session_id: directory
        with patch.object(os, "stat", stat):
            panel.load_session(session_id)
        await pilot.app.workers.wait_for_complete()
        assert panel._status == "Error reading session file: Cannot inspect primary"
        assert not panel.session_path and not panel._formatted_json


async def test_session_data_keeps_the_active_store_when_custom_root_becomes_writable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.config import settings
    from chrys.service.state.store import JsonFileStateStore
    from tests.service.state._store_helpers import write_legacy_envelope
    from tests.support.tui_app_harness import make_chrys_app

    custom = tmp_path / "custom"
    monkeypatch.setenv(settings.SESSION_ROOT_DIR_ENV_VAR, str(custom))
    session_id = "12345678-abcd-4111-8222-123456789abc"
    stale = write_legacy_envelope(custom / "sessions" / "12345678abcd.json", session_id, title="stale")
    temporary_file = settings.tempfile.TemporaryFile

    def deny_custom_writes(*args, **kwargs):
        if kwargs.get("dir") == stale.parent:
            raise PermissionError("read-only sessions directory")
        return temporary_file(*args, **kwargs)

    with monkeypatch.context() as startup:
        startup.setattr(settings.tempfile, "TemporaryFile", deny_custom_writes)
        runtime = JsonFileStateStore()
    active = write_legacy_envelope(runtime.session_dir(session_id).parent / stale.name, session_id, title="active")
    assert active != stale
    app = make_chrys_app(tmp_path, state_store=runtime)
    async with app.run_test(size=(120, 32)) as pilot:
        app.screen.chat_session_id = session_id
        await pilot.pause()
        assert app.screen._view_adapter.current_chat_session_id() == session_id
        await pilot.press("f12")
        await pilot.pause()
        assert await pilot.click("#session-data")
        panel = app.screen.query_one(SessionJsonPanel)
        await wait_for(lambda: bool(panel.session_path), pilot=pilot, description="verified session file")
        assert panel.session_path == str(active)
        assert '"active"' in panel._formatted_json
    assert active.exists() and stale.exists()
