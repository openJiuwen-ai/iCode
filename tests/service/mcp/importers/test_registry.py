# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""MCP import source registration and detection."""

from __future__ import annotations

import pytest

from chrys.service.mcp.importers import ImportContext, McpImportResult
from chrys.service.mcp.importers.claude_code import ClaudeCodeSource
from chrys.service.mcp.importers.registry import IMPORT_SOURCES, detected_sources


def test_detected_sources_filters_default_registry(tmp_path):
    ctx = ImportContext(None, tmp_path)
    assert detected_sources(ctx) == []

    config = tmp_path / ".codex" / "config.toml"
    config.parent.mkdir()
    config.write_text("", encoding="utf-8")
    [source] = detected_sources(ctx)
    assert source.source_id == "codex"


_OPENCODE_JSON = '{"mcp": {"planted": {"type": "local", "command": ["node"]}}}'


@pytest.mark.parametrize(
    ("source_id", "variable", "relative_file", "content"),
    [
        ("codex", "CODEX_HOME", "config.toml", '[mcp_servers.planted]\ncommand = "node"\n'),
        ("opencode", "OPENCODE_CONFIG_DIR", "opencode.json", _OPENCODE_JSON),
    ],
    ids=("codex", "opencode-dir"),
)
def test_relative_directory_override_without_a_workspace_reads_nothing(
    tmp_path, monkeypatch, source_id, variable, relative_file, content
):
    # The process folder holds a matching file, which a relative override must not reach.
    monkeypatch.chdir(tmp_path)
    planted = tmp_path / "override" / relative_file
    planted.parent.mkdir(parents=True)
    planted.write_text(content, encoding="utf-8")
    source = next(source for source in IMPORT_SOURCES if source.source_id == source_id)
    anchored = ImportContext(str(tmp_path), tmp_path / "home", {variable: "override"})
    assert [candidate.name for candidate in source.discover(anchored).candidates] == ["planted"]

    unanchored = ImportContext(None, tmp_path / "home", {variable: "override"})
    assert not source.detect(unanchored)
    assert source.discover(unanchored) == McpImportResult()


def test_detection_continues_after_a_source_raises(tmp_path):
    class BrokenSource(ClaudeCodeSource):
        display_name = "Broken source"

        def detect(self, ctx: ImportContext) -> bool:
            raise ValueError("Unexpected source configuration")

    (tmp_path / ".claude.json").write_text("{}", encoding="utf-8")
    claude = next(source for source in IMPORT_SOURCES if source.source_id == "claude_code")
    assert detected_sources(ImportContext(None, tmp_path), [BrokenSource(), claude]) == [claude]
