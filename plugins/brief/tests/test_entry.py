# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""What the entry iCode loads registers, and that the manifest and point files describe it."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import re
from pathlib import Path

import plugins.brief as loaded_entry
import yaml
from plugins.brief.scripts import brief as manifest_entry

from chrys.extensions import HistoryChange, ModelReply, ModelRequest, ObservedResult, UserInput
from chrys.service.plugins.managed_extensions import observer_events
from chrys.service.plugins.sources import fetch_source

_ROOT = Path(__file__).resolve().parents[1]
_TOOLS = ["inspect_brief", "update_brief_requirements", "update_brief", "review_brief"]


def _manifest():
    return yaml.safe_load((_ROOT / "icode.plugin.yaml").read_text(encoding="utf-8"))


def test_loaded_entry_registers_every_point():
    extension = loaded_entry.extension

    assert [tool.name for tool in extension.tools] == _TOOLS
    assert [(context.name, context.func.__name__) for context in extension.contexts] == [
        ("brief_tools", "instructions")
    ]
    assert [hook.func.__name__ for hook in extension.after_tool_hooks] == ["stage"]
    assert extension.before_tool_hooks == ()
    assert {observer.event: observer.func.__name__ for observer in extension.observers} == {
        UserInput: "capture",
        HistoryChange: "reconcile",
        ObservedResult: "confirm_tool_result",
        ModelRequest: "offer",
        ModelReply: "reply",
    }
    assert extension.runtime_factory.func.__name__ == "start"


def test_both_entries_register_the_tools_the_manifest_exports():
    manifest = _manifest()
    exported = manifest["components"]["extension/brief"]["exports"]["tools"]
    listed = list(yaml.safe_load((_ROOT / "tools/brief.yaml").read_text(encoding="utf-8"))["tools"])

    assert exported == listed == _TOOLS
    assert [tool.name for tool in manifest_entry.extension.tools] == _TOOLS
    # The loaded entry takes the very functions the manifest-driven one resolved.
    assert [tool.func for tool in loaded_entry.extension.tools] == [
        tool.func for tool in manifest_entry.extension.tools
    ]


def test_managed_package_matches_the_shared_entry():
    manifest = fetch_source(str(_ROOT)).manifest
    assert manifest.plugin_id == "icode/brief"
    assert not manifest.diagnostics
    component = manifest.components["extension/brief"]
    assert (_ROOT / component.path).samefile(loaded_entry.__file__)
    assert component.raw["uses_model"] is True
    extension = loaded_entry.extension
    assert component.exports == {
        "tools": _TOOLS,
        "contexts": [ctx.name for ctx in extension.contexts],
        "after_tool_hooks": [hook.name for hook in extension.after_tool_hooks],
        "observers": observer_events(extension.observers),
        "runtime": extension.runtime_factory.scope,
    }
    assert list(manifest.default_enabled_roots()) == ["shortcut/brief"]
    assert manifest.components["shortcut/brief"].raw["uses"] == [{"ref": "extension/brief", "tools": _TOOLS}]
    assert manifest.bindings["agent/brief-eval"] == {
        "extensions": [{"ref": "extension/brief"}],
        "model": {"input": "eval_model"},
    }
    assert manifest.inputs["eval_model"].kind == "model"


def test_manifest_driven_entry_lacks_the_points_only_the_loaded_entry_registers():
    # The reason the point files alone do not describe a running plugin: no input capture.
    events = {observer.event for observer in manifest_entry.extension.observers}

    assert UserInput not in events
    assert events == {ObservedResult, ModelRequest, ModelReply}


def test_manifest_and_changelog_carry_the_same_build_number():
    version = _manifest()["version"]
    changelog = (_ROOT / "CHANGELOG.md").read_text(encoding="utf-8")

    build = re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+(\d{4})", version)
    assert build is not None, version
    newest = re.search(r"^## (.+)$", changelog, re.MULTILINE)
    assert newest is not None
    assert newest.group(1) == build.group(1)
