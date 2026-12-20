# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A probe, a workflow confirmation and a plugin grant authorize different operations."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from chrys.foundation.config.settings import Settings
from chrys.foundation.platform import get_platform
from chrys.orchestration.plugin_test import preview_test, run_test
from chrys.orchestration.session_host import WorkflowRunRejectedError
from chrys.orchestration.workflows.preview import REJECT_NOT_CONFIRMED, WorkflowPreviewError
from chrys.service.llm.mock import MockChatClient, MockResponse
from chrys.service.plugins.errors import ManifestError, PlanError
from chrys.service.plugins.plan import apply_plan, plan_disable, plan_enable, plan_install
from chrys.service.plugins.state import state_backup_path, state_file_path
from chrys.service.workflows.layout import run_dir
from chrys.service.workflows.ledger import ConfirmationLedger, ledger_path
from chrys.service.workflows.records import read_run_started
from tests.orchestration.workflows._hosting import (
    install_workflow_model,
    make_host,
    make_workdir,
    patch_runtime,
    write_workflow,
)
from tests.support.workflow_workers import python_workflow

PLUGIN = "acme/flow"
COMPONENT = "workflow/review"
ROUTE = f"{PLUGIN}:{COMPONENT}"
SOURCE = python_workflow(
    """import os
from pathlib import Path
def review(value):
    Path("node-ran").write_text(value.text, encoding="utf-8")
    return os.environ.get("TEST_PARENT_ONLY", "ok")
""",
    "review",
)


def _install(tmp_path: Path, source: bytes = SOURCE, *, shared_entry: bool = False) -> Path:
    config = get_platform().config_dir
    package = tmp_path / "package"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/flow\nversion: 1.0.0\ncomponents:\n  workflow/review: {path: review.py}\n"
        + ("  workflow/other: {path: review.py}\n" if shared_entry else ""),
        encoding="utf-8",
    )
    (package / "review.py").write_bytes(source)
    plan, fetched = plan_install(config, str(package), scope="user")
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)
    return config


def test_rebinding_an_interpreter_changes_preload_trust_without_changing_package(tmp_path: Path) -> None:
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import plan_configure
    from chrys.service.workflows.discovery import discover_workflows

    config = get_platform().config_dir
    package = tmp_path / "package"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        "plugin_api: 1\nid: acme/flow\nversion: 1.0.0\ninputs:\n  python: {type: interpreter}\n"
        "components:\n  workflow/review: {path: review.py}\n"
        "bindings:\n  workflow/review: {interpreter: {input: python}}\n",
        encoding="utf-8",
    )
    (package / "review.py").write_bytes(SOURCE)
    plan, fetched = plan_install(config, str(package), scope="user", inactive=True)
    apply_plan(config, plan, fetched_source=fetched, confirm_digest=plan.plan_digest)

    def bind(name: str):
        executable = tmp_path / name
        executable.write_bytes(b"stub")
        executable.chmod(0o755)
        edit = BindingEdit(inputs={"python": str(executable)})
        change = plan_configure(config, PLUGIN, scope="user", bindings=edit)
        apply_plan(config, change, confirm_digest=change.plan_digest)

    bind("first.exe")
    enable = plan_enable(config, PLUGIN, scope="user")
    apply_plan(config, enable, confirm_digest=enable.plan_digest)
    before = discover_workflows(config_dir=config, workdir=tmp_path).find(ROUTE)
    bind("second.exe")
    after = discover_workflows(config_dir=config, workdir=tmp_path).find(ROUTE)
    assert before.plugin.tree == after.plugin.tree
    assert before.source_digest != after.source_digest


@pytest.mark.parametrize("backup_only", [False, True])
async def test_unreadable_registry_keeps_native_workflows_available(tmp_path: Path, backup_only: bool) -> None:
    config = _install(tmp_path)
    project = make_workdir(tmp_path)
    write_workflow(project, "local", SOURCE)
    if backup_only:
        state_file_path(config).replace(state_backup_path(config))
    else:
        state_file_path(config).write_text("broken", encoding="utf-8")
    host = make_host(tmp_path, project=project)
    try:
        assert host.workflow_catalog.discover().find(ROUTE) is None
        prepared = await host.preview_workflow(host.workflow_target("local"), trust=True)
        host.confirm_workflow(prepared)
        result = await host.run_workflow_until_final(prepared, input_text="native")
        assert result.outcome.value == "completed", result.error
        assert (project / "node-ran").read_text(encoding="utf-8") == "native"
    finally:
        await host.shutdown()


async def test_replacing_a_directory_requires_new_plugin_load_confirmation(tmp_path: Path) -> None:
    _install(tmp_path, SOURCE + b'\nPath("loaded").touch()\n')
    project = make_workdir(tmp_path)
    host = make_host(tmp_path, project=project)
    try:
        target = host.workflow_target(ROUTE)
        prepared = await host.preview_workflow(target, trust=True)
        host.confirm_workflow(prepared)
        assert (project / "loaded").exists()
        project.rename(tmp_path / "previous")
        project.mkdir()
        with pytest.raises(WorkflowPreviewError) as error:
            await host.preview_workflow(target)
        assert error.value.code == REJECT_NOT_CONFIRMED
        with pytest.raises(WorkflowRunRejectedError) as rejected:
            await host.run_workflow_until_final(target, input_text="new")
        assert rejected.value.event.error == REJECT_NOT_CONFIRMED
        assert not (project / "loaded").exists()
    finally:
        await host.shutdown()


async def test_shared_entry_preserves_separate_workflow_confirmations(tmp_path: Path) -> None:
    config = _install(tmp_path, shared_entry=True)
    host = make_host(tmp_path, project=make_workdir(tmp_path))
    try:
        first = await host.preview_workflow(host.workflow_target(ROUTE), trust=True)
        host.confirm_workflow(first)
        other = host.workflow_target(f"{PLUGIN}:workflow/other")
        with pytest.raises(WorkflowPreviewError) as error:
            await host.preview_workflow(other)
        assert error.value.code == REJECT_NOT_CONFIRMED
        second = await host.preview_workflow(other, trust=True)
        host.confirm_workflow(second)
        ledger = ConfirmationLedger(ledger_path(config))
        assert ledger.is_confirmed(first.preview.ledger_entry())
        assert ledger.is_confirmed(second.preview.ledger_entry())
        result = await host.run_workflow_until_final(first, input_text="approved")
        assert result.outcome.value == "completed", result.error
    finally:
        await host.shutdown()


def test_packaged_entry_must_fit_workflow_source_history(tmp_path: Path) -> None:
    from chrys.service.workflows.discovery import MAX_SOURCE_BYTES

    with pytest.raises(ManifestError, match=r"review\.py") as error:
        _install(tmp_path, b"#" + b"x" * MAX_SOURCE_BYTES)
    assert error.value.code == "invalid_workflow"


def test_packaged_workflow_cannot_choose_an_unbound_interpreter(tmp_path: Path) -> None:
    with pytest.raises(ManifestError, match="interpreter"):
        _install(tmp_path, b'# /// script\n# [tool.chrys]\n# python = "tool"\n# ///\n' + SOURCE)


async def test_probe_never_runs_a_node_or_confirms_a_workflow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config = _install(tmp_path)
    work = make_workdir(tmp_path)
    preview = preview_test(config, work, PLUGIN, COMPONENT)
    monkeypatch.chdir(tmp_path)
    report = await run_test(config, Path(work.name), PLUGIN, COMPONENT, preview["digest"])
    assert report["nodes"] == 1
    assert not (work / "node-ran").exists()
    assert not ledger_path(config).exists()
    with pytest.raises(PlanError, match="digest"):
        await run_test(config, tmp_path, PLUGIN, COMPONENT, preview["digest"])
    disable = plan_disable(config, PLUGIN, scope="user")
    apply_plan(config, disable, confirm_digest=disable.plan_digest)
    with pytest.raises(PlanError, match="Enable"):
        await run_test(config, work, PLUGIN, COMPONENT, preview["digest"])


@pytest.mark.parametrize("model_id", ["mock-local", ""])
async def test_session_remembers_the_workdir_plugin_default_without_a_chat_registration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, model_id: str
) -> None:
    project = make_workdir(tmp_path)
    profile_id = install_workflow_model(tmp_path, project, model_id=model_id)
    write_workflow(
        project,
        "review",
        b"from chrys.workflows import WorkflowBuilder\n"
        b"wf = WorkflowBuilder('review')\n"
        b"a = wf.agent('reviewer', profile='Headless')\n"
        b"wf.start(a)\nwf.output(a)\nworkflow = wf.build()\n",
    )
    patch_runtime(monkeypatch, [MockChatClient(responses=[]), MockChatClient(responses=[MockResponse(text="ok")])])
    host = make_host(tmp_path, project=project, settings=Settings(model_profile="acme/kit:model/local"))
    try:
        prepared = await host.preview_workflow(host.workflow_target("review"), trust=True)
        host.confirm_workflow(prepared)
        result = await host.run_workflow_until_final(prepared, input_text="review")
        assert result.outcome.value == "completed", result.error
        session = host.workflow_session_id
        assert host.workflow_session_dir is not None
        started = read_run_started(run_dir(host.workflow_session_dir, result.run_id))
    finally:
        await host.shutdown()
    resumed = make_host(tmp_path, project=project)
    try:
        await resumed.load_workflow_session(session)
        target = resumed.workflow_target("review")
        assert target.model and target.model.profile_id == profile_id
        assert target.model.model_id == model_id
        assert started.model == target.model
        restored = await resumed.preview_workflow(target)
        assert restored.preview.binding_digest == prepared.preview.binding_digest
    finally:
        await resumed.shutdown()


async def test_python_root_preserves_native_short_id_and_pins_the_grant_across_resume(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = _install(tmp_path)
    work = make_workdir(tmp_path)
    monkeypatch.setenv("TEST_PARENT_ONLY", "private")
    write_workflow(work, "review", SOURCE)
    host = make_host(tmp_path, project=work)
    try:
        discovery = host.workflow_catalog.discover()
        assert discovery.find("review").source_kind == "workdir"
        assert discovery.find(ROUTE).source_kind == "plugin"
        prepared = await host.preview_workflow(host.workflow_target(ROUTE), trust=True)
        entry = prepared.preview.ledger_entry()
        assert entry.binding_digest
        ledger = ConfirmationLedger(ledger_path(config))
        ledger.confirm(replace(entry, binding_digest=""))
        with pytest.raises(WorkflowRunRejectedError):
            await host.run_workflow_until_final(prepared, input_text="unauthorized")
        assert not (work / "node-ran").exists()
        host.confirm_workflow(prepared)
        result = await host.run_workflow_until_final(prepared, input_text="approved")
        assert result.outcome.value == "completed", result.error
        assert result.outputs[0].value.text == "ok"
        session = host.workflow_session_id
    finally:
        await host.shutdown()
    for planner in (plan_disable, plan_enable):
        plan = planner(config, PLUGIN, scope="user")
        apply_plan(config, plan, confirm_digest=plan.plan_digest)
    resumed = make_host(tmp_path, project=work)
    try:
        await resumed.load_workflow_session(session)
        updated = await resumed.preview_workflow(resumed.workflow_target(ROUTE), trust=True)
        assert updated.preview.binding_digest != entry.binding_digest
        resumed.confirm_workflow(updated)
        with pytest.raises(WorkflowRunRejectedError, match="bindings changed"):
            await resumed.run_workflow_until_final(updated, input_text="changed")
        assert (work / "node-ran").read_text(encoding="utf-8") == "approved"
    finally:
        await resumed.shutdown()
