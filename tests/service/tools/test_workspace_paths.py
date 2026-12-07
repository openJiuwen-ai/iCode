# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workspace containment compares where a path's folders really are, not how they are spelled."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

from chrys.service.tools.workspace_paths import is_path_within, is_write_within
from tests.support.symlinks import directory_link_or_skip, symlink_or_skip


@pytest.fixture
def folders(tmp_path: Path) -> tuple[Path, Path]:
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    return workspace, outside


def test_a_path_in_the_base_is_within(folders: tuple[Path, Path]) -> None:
    workspace, _ = folders
    assert is_path_within(str(workspace), str(workspace))
    assert is_path_within(str(workspace / "src" / "new" / "file.txt"), str(workspace))


def test_a_path_outside_the_base_is_not_within(folders: tuple[Path, Path]) -> None:
    workspace, outside = folders
    assert not is_path_within(str(outside / "file.txt"), str(workspace))
    # A sibling that shares the base's name as a prefix is a different folder.
    assert not is_path_within(f"{workspace}-other{os.sep}file.txt", str(workspace))


def test_dots_are_removed_before_the_folders_are_resolved(folders: tuple[Path, Path]) -> None:
    """As the tools resolve them: a ".." after a link climbs the path as written, not the link's target."""
    workspace, _ = folders
    inside = os.path.join(str(workspace), "src", "..", "file.txt")
    outside = os.path.join(str(workspace), "..", "outside", "file.txt")
    assert is_path_within(inside, str(workspace))
    assert not is_path_within(outside, str(workspace))


def test_another_spelling_of_the_base_is_within(tmp_path: Path) -> None:
    """The base and the path may name the same folder through a link."""
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    directory_link_or_skip(link, real)
    assert is_path_within(str(real / "file.txt"), str(link))
    assert is_path_within(str(link / "file.txt"), str(real))


def test_a_folder_link_that_leads_out_of_the_base_is_not_within(folders: tuple[Path, Path]) -> None:
    workspace, outside = folders
    directory_link_or_skip(workspace / "link", outside)
    assert not is_path_within(str(workspace / "link" / "file.txt"), str(workspace))
    # Resolved although nothing under the link exists yet.
    assert not is_path_within(str(workspace / "link" / "new" / "file.txt"), str(workspace))
    assert is_path_within(str(workspace / "new" / "file.txt"), str(workspace))


def test_the_final_name_is_judged_where_the_entry_sits(folders: tuple[Path, Path]) -> None:
    """A write replaces the final entry instead of following it, so a final link is not an escape."""
    workspace, outside = folders
    symlink_or_skip(workspace / "leaf.txt", outside / "victim.txt")
    assert is_path_within(str(workspace / "leaf.txt"), str(workspace))
    assert not is_path_within(str(outside / "victim.txt"), str(workspace))


def test_a_dangling_final_link_is_still_an_entry_in_its_folder(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    symlink_or_skip(workspace / "leaf.txt", tmp_path / "missing.txt")
    assert is_path_within(str(workspace / "leaf.txt"), str(workspace))


@pytest.mark.skipif(sys.platform == "win32", reason="A Windows path is absolute on every host")
def test_a_path_absolute_only_under_the_other_platforms_rules_is_within_nothing() -> None:
    assert not is_path_within(r"C:\ws\file.txt", r"C:\ws")


def test_a_relative_base_contains_nothing(folders: tuple[Path, Path]) -> None:
    workspace, _ = folders
    assert not is_path_within(str(workspace / "file.txt"), "workspace")


def test_a_location_that_cannot_be_resolved_is_not_known_to_be_inside(
    folders: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, _ = folders

    def unresolved(_: str) -> str:
        raise OSError("simulated realpath failure")

    monkeypatch.setattr(os.path, "realpath", unresolved)
    assert not is_path_within(str(workspace / "file.txt"), str(workspace))
    assert not is_write_within(str(workspace / "file.txt"), (str(workspace),))


def test_is_write_within_accepts_any_of_the_roots(tmp_path: Path) -> None:
    workspace, outside = tmp_path / "workspace", tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    registered = tmp_path / "registered"
    registered.mkdir()
    directory_link_or_skip(workspace / "link", outside)
    roots = (str(workspace), str(registered))

    assert is_write_within(str(workspace / "file.txt"), roots)
    assert is_write_within(str(registered / "file.txt"), roots)
    assert not is_write_within(str(outside / "file.txt"), roots)
    assert not is_write_within(str(workspace / "link" / "file.txt"), roots)
    assert not is_write_within(str(outside / "file.txt"), ())
