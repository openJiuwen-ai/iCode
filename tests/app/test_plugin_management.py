# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A session selects its own directory and can only execute what was previewed."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from acp import RequestError
from rich.console import Console

from chrys.app.acp.server import ChrysAcpServer
from chrys.app.cli import plugin
from chrys.app.plugin_extensions import list_extension_mounts, preview_extension_mount
from chrys.app.plugin_management import Preview, preview_command
from chrys.app.plugin_summary import PluginSummary
from chrys.foundation.platform import get_platform
from chrys.service.plugins.bindings import native_consumers
from chrys.service.plugins.errors import PluginError
from chrys.service.plugins.plan import apply_plan, plan_install


@pytest.fixture
def server(tmp_path):
    manager = MagicMock()
    manager.get.return_value = SimpleNamespace(cwd=str(tmp_path))
    return ChrysAcpServer(manager, initial_vision=False)


@pytest.mark.parametrize(
    "argv",
    [
        ["--help"],
        ["show", "--help"],
        ["list", "-C", "."],
        ["disable", "acme/kit", "--scope-id", "other"],
        ["install", "kit", "--scope", "user", "--confirm", "digest"],
    ],
)
def test_embedded_parser_rejects_external_selectors_without_writing_to_stdio(tmp_path, argv, capsys):
    with pytest.raises(PluginError):
        preview_command(get_platform().config_dir, tmp_path, argv)
    assert capsys.readouterr() == ("", "")


async def test_tui_plugin_install_preserves_windows_paths(tmp_path, monkeypatch):
    from chrys.app.tui.screens.main import screen

    platform = replace(get_platform(), os_name="windows")
    monkeypatch.setattr(screen, "get_platform", lambda: platform)
    preview = MagicMock(return_value={})
    monkeypatch.setattr("chrys.app.plugin_management.preview_command", preview)
    main = MagicMock()
    main._workspace_cwd.return_value = str(tmp_path)
    await screen.MainScreen._manage_plugins(main, r"install .\kit --scope workdir")
    preview.assert_called_once_with(platform.config_dir, tmp_path, ["install", r".\kit", "--scope", "workdir"])


def test_tui_probe_shows_the_target_and_credential_reference(tmp_path, monkeypatch):
    monkeypatch.setenv("REVIEW_TOKEN", "never-display")
    payload = {
        "action": "list_tools",
        "workdir": str(tmp_path),
        "component": "acme/kit:mcp/docs",
        "consumer": "chat:Code",
        "instance_id": "docs",
        "server": {
            "name": "docs",
            "url": "https://docs.example.org/mcp",
            "headers": {"Authorization": {"env": "REVIEW_TOKEN"}},
        },
        "digest": "private-handle",
    }
    text = PluginSummary().preview(Preview(tmp_path, ("acme/kit", "mcp/docs"), payload)).plain
    assert all(
        field in text
        for field in (
            "acme/kit:mcp/docs  ·  docs",
            "Code",
            str(tmp_path),
            "https://docs.example.org/mcp",
            "Authorization  ←  $REVIEW_TOKEN",
        )
    )
    assert "never-display" not in text and "private-handle" not in text and "{" not in text


@pytest.mark.parametrize(
    ("os_name", "command"),
    [
        ("windows", r'check.py "C:\Project Files\kit" ""'),
        ("linux", "check.py '/project files/kit' ''"),
    ],
)
def test_hook_preview_quotes_arguments_and_keeps_environment_values_private(monkeypatch, os_name, command):
    platform = replace(get_platform(), os_name=os_name)
    monkeypatch.setattr("chrys.app.plugin_summary.get_platform", lambda: platform)
    hook = {
        "entry": {"event": "before_tool_call"},
        "script": {"path": "check.py"},
        "interpreter": None,
        "args": [r"C:\Project Files\kit" if platform.is_windows else "/project files/kit", ""],
        "env": {"CHECK_MODE": {"value": "private-mode"}, "TOKEN": {"env": "CHECK_TOKEN"}},
    }
    node = {"component": "hook/check", "consumer": "*", "hook": hook}
    text = PluginSummary().bindings({"config_snapshot": {"bindings": {"nodes": [node]}}}, "acme/kit").plain
    assert command in text
    assert "run.env=CHECK_MODE" in text and "TOKEN  ←  $CHECK_TOKEN" in text
    assert "private-mode" not in text


@pytest.mark.parametrize("uses_model", [False, True])
def test_extension_preview_shows_model_permission_only_when_requested(uses_model):
    node = {"component": "extension/lint", "consumer": "chat:Code", "uses_model": uses_model}
    text = PluginSummary().bindings({"config_snapshot": {"bindings": {"nodes": [node]}}}, "acme/kit").plain
    assert ("can call the current model" in text) is uses_model


def test_preview_names_only_agents_that_share_the_same_live_instance(tmp_path):
    package = tmp_path / "kit"
    package.mkdir()
    (package / "agent.yaml").write_text("name: Review\ninstructions: Review.\n", encoding="utf-8")
    (package / "browser.py").write_text("", encoding="utf-8")
    (package / "flow.py").write_text("", encoding="utf-8")
    (package / "icode.plugin.yaml").write_text(
        """\
plugin_api: 1
id: acme/agents
version: 1.0.0
public: [extension/browser]
settings:
  language: {type: string, default: en}
components:
  agent/one: {path: agent.yaml}
  agent/two: {path: agent.yaml}
  agent/three: {path: agent.yaml}
  workflow/check: {path: flow.py}
  extension/browser:
    path: browser.py
    runtime: host
    exports: {runtime: session}
    settings: [language]
    instance_settings: [language]
bindings:
  agent/one:
    extensions: [{ref: extension/browser}, {ref: extension/browser, as: spare}]
    sub_agents: [{ref: agent/two}]
  agent/two:
    extensions: [{ref: extension/browser, with: {settings: {language: en}}}]
  agent/three:
    extensions: [{ref: extension/browser, with: {settings: {language: fr}}}]
  workflow/check:
    agents: {reviewer: {ref: agent/two}}
""",
        encoding="utf-8",
    )
    plan, _ = plan_install(get_platform().config_dir, str(package), scope="user")
    text = PluginSummary().bindings(plan.operation, plan.plugin_id).plain
    assert "Available to other plugins  extension/browser" in text
    assert [line for line in text.splitlines() if line.startswith("Share one instance")] == [
        "Share one instance in this chat  agent/one, agent/two"
    ]
    assert "extension/browser  ·  spare" in text
    assert "agent/three" in text and "language=fr" in text
    assert "agent/one → acme/agents:agent/two" in text
    assert "workflow/check → reviewer" in text


def test_plugin_footer_reports_shared_diagnostics_once() -> None:
    def listing(scope, *messages):
        return {
            "target_scope": scope,
            "plugins": [{"plugin_id": "acme/kit"}],
            "diagnostics": [{"message": msg} for msg in messages],
        }

    here = listing("workdir", "Invalid cache", "Directory issue")
    defaults = listing("user", "Invalid cache", "Global issue")
    footer = PluginSummary().list_footer(here, defaults, include_help=False).plain
    assert footer.count("Invalid cache") == 1
    assert "Directory issue" in footer and "Global issue" in footer


def test_plugin_list_highlights_only_the_name_or_fallback_id(tmp_path):
    fields = {
        "version": "1.0.0",
        "status": "active",
        "active_roots": [],
        "installed_version": None,
        "settings_pending_enable": False,
    }
    rows = [
        dict(fields, name="[Review]", plugin_id="acme/review"),
        dict(fields, plugin_id="acme/tools"),
    ]
    text = PluginSummary().result({"target_scope": "user", "plugins": rows}, tmp_path)
    console = Console()
    for title in (" [Review] ", " acme/tools "):
        start = text.plain.index(title)
        assert text.get_style_at_offset(console, start).reverse
        assert text.get_style_at_offset(console, start + len(title) - 1).reverse
        assert not text.get_style_at_offset(console, start + len(title)).reverse
    assert not text.get_style_at_offset(console, text.plain.index("acme/review")).reverse
    assert not text.get_style_at_offset(console, text.plain.index("1.0.0")).reverse


async def test_summary_separates_inherited_bindings_from_a_dormant_install(tmp_path):
    config = get_platform().config_dir
    package = tmp_path / "kit"
    package.mkdir()
    manifest = package / "icode.plugin.yaml"
    manifest.write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\n"
        "inputs:\n  token: {type: secret, optional: true}\ncomponents:\n  mcp/git: {path: git.yaml}\n",
        encoding="utf-8",
    )
    (package / "git.yaml").write_text(
        "name: git\ntransport: http\nurl: https://git.example.org/mcp\n", encoding="utf-8"
    )

    async def apply(*args):
        change = preview_command(config, tmp_path, list(args))
        assert isinstance(change, Preview)
        await change.confirm(config)

    await apply("install", "kit", "--scope", "user", "--inactive")
    await apply("configure", "acme/kit", "--scope", "user", "--bind-input", 'token={"env":"KIT_TOKEN"}')
    await apply("configure", "acme/kit", "--scope", "user", "--consumer", "Code", "--attach", "mcp=mcp/git")
    manifest.write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 2.0.0\ndescription: Dormant version\n"
        "settings:\n  size: {type: integer, default: 2}\ncomponents:\n  shortcut/review: {path: review.md}\n",
        encoding="utf-8",
    )
    (package / "review.md").write_text("Review it.\n", encoding="utf-8")
    await apply("install", "kit", "--scope", "workdir", "--inactive")
    await apply("configure", "acme/kit", "--scope", "workdir", "--set", "size=3")
    listing = preview_command(config, tmp_path, [])
    assert isinstance(listing, dict)
    summary = PluginSummary().result(listing, tmp_path).plain
    assert "acme/kit  ·  1.0.0  ·  Active" in summary
    assert "Installed here" in summary and "2.0.0" in summary
    assert "Settings take effect when the plugin is enabled" in summary
    current = preview_command(config, tmp_path, ["show", "acme/kit"])
    assert isinstance(current, dict)
    detail = PluginSummary().result(current, tmp_path).plain
    assert "1.0.0" in detail and "2.0.0" in detail
    assert "Source" in detail and "Settings" in detail
    (mount_id,) = current["bindings"]["mounts"]
    assert f"chat:Code  →  mcp/git  ·  {mount_id}" in detail
    assert "token=$KIT_TOKEN" in detail
    assert "Dormant version" not in detail and "shortcut/review" not in detail


async def test_session_preview_and_cli_share_plan_and_receipt(tmp_path, server, capsys):
    package = tmp_path / "kit"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/kit\nversion: 1.0.0\nsettings:\n  size: {type: integer, default: 2}\ncomponents:\n  shortcut/review: {path: review.md}\n",
        encoding="utf-8",
    )
    (package / "review.md").write_text("Review it.\n", encoding="utf-8")
    request = {"sessionId": "s", "action": "preview", "argv": ["install", "kit", "--scope", "workdir"]}
    operation = preview_command(get_platform().config_dir, tmp_path, request["argv"])
    assert isinstance(operation, Preview)
    preview = PluginSummary().preview(operation).plain
    assert all(field in preview for field in ("acme/kit", "shortcut/review", str(tmp_path)))
    assert operation.digest not in preview and "{" not in preview
    pending = await server.ext_method("chrys/plugins", request)
    read = await server.ext_method("chrys/plugins", request | {"argv": ["plan", "kit", "--scope", "workdir"]})
    assert set(read) == {"result"}
    summary = PluginSummary().result(read["result"], tmp_path).plain
    assert "Preview only" in summary and "shortcut/review" in summary
    # A read-only plan must not supersede the pending installation.
    assert pending["purpose"] == "apply"
    assert pending["preview"]["plan_digest"] == pending["digest"]
    confirm = {"sessionId": "s", "action": "apply", "handle": pending["handle"], "digest": pending["digest"]}
    for edit in ({"sessionId": "other"}, {"action": "test"}, {"digest": "other"}):
        with pytest.raises(RequestError):
            await server.ext_method("chrys/plugins", confirm | edit)

    receipt = await server.ext_method("chrys/plugins", confirm)
    cli_args = plugin.build_parser().parse_args(["show", "acme/kit", "-C", str(tmp_path), "--json"])
    plugin._show_plugins(get_platform().config_dir, cli_args, as_json=True)
    status = json.loads(capsys.readouterr().out)
    assert status["manifest"]["settings"]["size"]["default"] == 2
    detail = PluginSummary().result(status, tmp_path).plain
    assert "size=2" in detail and "shortcut/review" in detail and "{" not in detail
    assert status["target_scope"] == receipt["receipt"]["target_scope"]
    read = await server.ext_method("chrys/plugins", request | {"argv": ["show", "--receipt", pending["digest"]]})
    assert read["result"] == receipt["receipt"]

    # Updating the contents in place need not change the manifest version.
    (package / "review.md").write_text("Review the changes.", encoding="utf-8")
    update = preview_command(get_platform().config_dir, tmp_path, ["update", "acme/kit", "--scope", "workdir"])
    assert isinstance(update, Preview)
    summary = PluginSummary().preview(update).plain
    change = update.payload["operations"][0]
    for key in ("current_source", "target_revision"):
        revision = change[key]["revision"]
        assert revision.removeprefix("tree:")[:10] in summary and revision not in summary


async def test_probe_handle_is_session_bound_cancellable_and_single_use(tmp_path, server, monkeypatch):
    from chrys.orchestration import plugin_test

    run = AsyncMock(return_value={"tools": ["review"]})
    monkeypatch.setattr(plugin_test, "run_test", run)
    monkeypatch.setattr(plugin_test, "preview_test", lambda *_: {"digest": "pinned"})
    request = {"sessionId": "s", "action": "preview", "argv": ["test", "acme/kit", "mcp/reviewer"]}

    async def prepare():
        pending = await server.ext_method("chrys/plugins", request)
        assert pending["purpose"] == "test"
        return {"sessionId": "s", "action": "test", "handle": pending["handle"], "digest": pending["digest"]}

    confirm = await prepare()
    await server.ext_method("chrys/plugins", confirm | {"action": "cancel"})
    with pytest.raises(RequestError):
        await server.ext_method("chrys/plugins", confirm)
    confirm = await prepare()
    server._cancel_pending_waits("s")
    with pytest.raises(RequestError):
        await server.ext_method("chrys/plugins", confirm)

    expired = preview_command(get_platform().config_dir, tmp_path, request["argv"])
    assert isinstance(expired, Preview)
    with pytest.raises(PluginError, match="expired"):
        await replace(expired, expires=0).confirm(get_platform().config_dir)
    confirm = await prepare()
    run.assert_not_awaited()
    assert await server.ext_method("chrys/plugins", confirm) == {"tools": ["review"]}
    with pytest.raises(RequestError):
        await server.ext_method("chrys/plugins", confirm)
    run.assert_awaited_once_with(get_platform().config_dir, tmp_path, "acme/kit", "mcp/reviewer", "pinned")


def test_cli_dynamic_probe_requires_separate_confirmation(tmp_path, monkeypatch, capsys):
    from chrys.orchestration import plugin_test

    run = AsyncMock(return_value={"tools": []})
    monkeypatch.setattr(plugin_test, "run_test", run)
    monkeypatch.setattr(plugin_test, "preview_test", lambda *_: {"digest": "pinned"})
    monkeypatch.setattr(plugin.headless, "prepare_runtime", lambda: None)
    argv = ["test", "acme/kit", "mcp/git", "-C", str(tmp_path), "--json"]
    assert plugin.main(argv) == 2
    assert json.loads(capsys.readouterr().out)["test"]["digest"] == "pinned"
    run.assert_not_awaited()
    assert plugin.main([*argv, "--confirm", "pinned"]) == 0
    run.assert_awaited_once_with(get_platform().config_dir, tmp_path, "acme/kit", "mcp/git", "pinned")
    capsys.readouterr()
    run.return_value = {"component": "acme/kit:mcp/git", "tools": ["review"]}
    assert plugin.main(["test", "acme/kit", "mcp/git", "--confirm", "pinned"]) == 0
    result = capsys.readouterr().out
    assert "Available tools" in result and "review" in result and "{" not in result


async def test_shortcut_and_agent_extension_are_distinct_in_plugin_overview(tmp_path: Path) -> None:
    package = tmp_path / "review"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        """\
plugin_api: 1
id: acme/review
name: Review
version: 1.0.0
components:
  shortcut/check:
    path: check.md
    uses: [{ref: extension/checks, tools: [lint_check]}]
  extension/checks:
    path: checks.py
    runtime: host
    exports:
      tools: [lint_check]
      observers: [on_user_input, after_model]
      after_tool_hooks: [fix]
""",
        encoding="utf-8",
    )
    (package / "check.md").write_text("---\ndescription: Review code\n---\nCheck it.", encoding="utf-8")
    (package / "checks.py").write_text('raise SystemExit("do not import")', encoding="utf-8")
    config = get_platform().config_dir
    plan, source = plan_install(config, str(package), scope="workdir", primary_cwd=tmp_path)
    apply_plan(config, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    agent_id = native_consumers()["chat:Code"]["profile"]

    def overview() -> str:
        data = preview_command(config, tmp_path, [], agent=("Code", agent_id))
        assert isinstance(data, dict)
        return PluginSummary().result(data, tmp_path).plain

    text = overview()
    assert "/check" in text and "Review code" in text and "Extensions for Code" in text
    assert "Not enabled" in text and "/plugins show acme/review" in text
    listing = list_extension_mounts(config, tmp_path, "workdir", "Code", agent_id)
    row = listing.rows[0]
    preview, restored = preview_extension_mount(config, tmp_path, listing, row)
    summary = PluginSummary().extension_change(preview, row, "Code", restored).plain
    assert "Code will start using Review" in summary and "/check" in summary and "lint_check" in summary
    assert "your messages" in summary and "model replies" in summary and "change the tool results" in summary
    assert "can call the current model" not in summary and "authorizations" not in summary
    await preview.confirm(config)
    assert "Enabled" in overview() and "Not enabled" not in overview()
