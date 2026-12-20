# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Managed hook compile, merge and dispatch-time authorization."""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

from chrys.service.hooks.events import HookEvent
from chrys.service.hooks.loader import merge_hooks_files
from chrys.service.hooks.manager import HookManager
from chrys.service.hooks.operation import HookOperation
from chrys.service.hooks.runner import HookResult, HookRunner
from chrys.service.hooks.schema import HooksFile
from chrys.service.mutations.restore_view import RollbackFiles
from chrys.service.mutations.types import FileSnapshot, RestoreOutcome
from chrys.service.plugins import managed_hooks as mh
from chrys.service.plugins import resolver
from chrys.service.plugins.errors import ManifestError
from chrys.service.plugins.manifest import ComponentSpec, InputSpec, PluginManifest, ResourceSpec

HOOK_YAML = b"""
version: 1
hooks:
  - id: format
    event: before_tool_call
    run: {type: script, path: format.py}
    execution: {mode: blocking}
"""


def _manifest(*, bindings: dict[str, Any] | None = None, resources: dict[str, ResourceSpec] | None = None):
    comp = ComponentSpec("hook/format", "hook", "format", "hooks/format.yaml", False, entry="format")
    return PluginManifest(
        plugin_api=1,
        plugin_id="acme/tools",
        version="1.0.0",
        components={comp.component_id: comp},
        inputs={
            "token": InputSpec("token", "secret"),
            "py": InputSpec("py", "interpreter"),
        },
        resources=resources or {},
        bindings={"hook/format": bindings} if bindings else {},
    ), comp


def _files(hook: bytes = HOOK_YAML) -> dict[str, bytes]:
    return {"hooks/format.yaml": hook, "hooks/format.py": b"print('x')\n"}


def test_compile_fixes_script_and_keeps_secret_as_reference() -> None:
    manifest, comp = _manifest(
        bindings={"env": {"API_TOKEN": {"input": "token", "prefix": "Bearer "}}, "args": ["--fast"]}
    )
    node = mh.compile_hook(manifest, comp, _files(), {}, {"token": {"env": "FORMAT_TOKEN"}})

    assert node["script"]["path"] == "hooks/format.py"
    assert node["script"]["sha256"] == hashlib.sha256(b"print('x')\n").hexdigest()
    assert node["env"]["API_TOKEN"] == {"env": "FORMAT_TOKEN", "prefix": "Bearer "}
    assert node["args"] == ["--fast"]
    assert node["entry"]["execution"]["on_error"] == "block"
    assert "FORMAT_TOKEN_VALUE" not in json.dumps(node)


def test_compile_rejects_escaping_script_path() -> None:
    manifest, comp = _manifest()
    hook = HOOK_YAML.replace(b"format.py", b"../../evil.py")
    with pytest.raises(ManifestError):
        mh.compile_hook(manifest, comp, _files(hook), {}, {})


def test_compile_rejects_path_written_twice() -> None:
    res = ResourceSpec("exec/format", "exec", "format", "bin/format.py")
    manifest, comp = _manifest(bindings={"run.path": {"ref": "exec/format"}}, resources={"exec/format": res})
    files = {**_files(), "bin/format.py": b"pass\n"}
    with pytest.raises(ManifestError):
        mh.compile_hook(manifest, comp, files, {}, {})


def test_compile_uses_exec_resource_when_bound() -> None:
    res = ResourceSpec("exec/format", "exec", "format", "bin/format.py")
    manifest, comp = _manifest(bindings={"run.path": {"ref": "exec/format"}}, resources={"exec/format": res})
    hook = HOOK_YAML.replace(b"run: {type: script, path: format.py}", b"run: {type: script}")
    node = mh.compile_hook(manifest, comp, {**_files(hook), "bin/format.py": b"pass\n"}, {}, {})
    assert node["script"]["path"] == "bin/format.py"


def test_compile_rejects_detach_and_durable() -> None:
    manifest, comp = _manifest()
    hook = HOOK_YAML.replace(b"{mode: blocking}", b"{mode: fire_and_forget, detach: true}")
    with pytest.raises(ManifestError):
        mh.compile_hook(manifest, comp, _files(hook), {}, {})
    hook = HOOK_YAML.replace(b"{mode: blocking}", b"{mode: async, delivery: durable}")
    with pytest.raises(ManifestError):
        mh.compile_hook(manifest, comp, _files(hook), {}, {})


def test_compile_rejects_weaker_gate_policy_and_unknown_suffix() -> None:
    manifest, comp = _manifest()
    hook = HOOK_YAML.replace(b"{mode: blocking}", b"{mode: blocking, on_error: warn}")
    with pytest.raises(ManifestError):
        mh.compile_hook(manifest, comp, _files(hook), {}, {})
    odd = HOOK_YAML.replace(b"format.py", b"format.exe")
    with pytest.raises(ManifestError):
        mh.compile_hook(manifest, comp, {**_files(odd), "hooks/format.exe": b"MZ"}, {}, {})


def test_optional_hook_interpreter_uses_only_a_supported_fallback() -> None:
    manifest, comp = _manifest(bindings={"interpreter": {"input": "py"}})
    with pytest.raises(ManifestError, match="required input"):
        mh.compile_hook(manifest, comp, _files(), {}, {})
    manifest.inputs["py"] = InputSpec("py", "interpreter", optional=True)
    node = mh.compile_hook(manifest, comp, _files(), {}, {})
    assert node["interpreter"] is None and not node["script"]["direct"]
    files = {"hooks/format.yaml": HOOK_YAML.replace(b"format.py", b"format.xyz"), "hooks/format.xyz": b"pass"}
    mh.validate_hook(manifest, comp, files)
    with pytest.raises(ManifestError, match="Unknown script suffix"):
        mh.compile_hook(manifest, comp, files, {}, {})
    direct = replace(manifest, executable_files=("hooks/format.xyz",))
    assert mh.compile_hook(direct, comp, files, {}, {})["script"]["direct"]
    pin = {"path": "/python", "sha256": "digest"}
    assert mh.compile_hook(manifest, comp, files, {}, {"py": pin})["interpreter"] == pin
    with pytest.raises(ManifestError, match="fingerprint"):
        mh.compile_hook(manifest, comp, files, {}, {"py": {}})


def test_validate_hook_needs_no_inputs() -> None:
    manifest, comp = _manifest(bindings={"env": {"API_TOKEN": {"input": "token"}}})
    mh.validate_hook(manifest, comp, _files())


@pytest.mark.parametrize("optional", [True, False])
@pytest.mark.parametrize("kind,extra", [("secret", {}), ("path", {"prefix": "-r"})])
def test_unset_hook_argument_still_checks_binding_type(optional: bool, kind: str, extra: dict) -> None:
    manifest, comp = _manifest(bindings={"args": [{"input": "rules", **extra}]})
    manifest.inputs["rules"] = InputSpec("rules", kind, optional=optional)
    with pytest.raises(ManifestError) as caught:
        mh.validate_hook(manifest, comp, _files())
    assert caught.value.code == "invalid_hook_binding"


def _compiled(name: str = "format") -> dict[str, Any]:
    manifest, comp = _manifest()
    node = mh.compile_hook(
        manifest,
        comp,
        _files(HOOK_YAML.replace(b"id: format", f"id: {name}".encode())) if name != "format" else _files(),
        {},
        {},
    )
    return {**node, "execution_scope": "scope"}


def _native(tmp_path: Path, hook_id: str = "native") -> HookManager:
    file = HooksFile(
        hooks=[
            mh.HookConfig(
                id=hook_id,
                event=HookEvent.BEFORE_TOOL_CALL,
                run=mh.HookRun(type="shell", shell="true"),
            )
        ]
    )
    return HookManager(file=file, hooks_dir=tmp_path / "hooks")


def test_merge_appends_after_native_without_mutating(tmp_path: Path) -> None:
    native = _native(tmp_path)
    merged = mh.merge_managed_hooks(native, [(_compiled(), tmp_path, "g1")], str(tmp_path))

    assert merged is not None and merged is not native
    assert [h.id for h in native.file.hooks] == ["native"]
    assert [h.id for h in merged.file.hooks] == ["acme/tools:hook/format", "native"]
    assert isinstance(merged.file.hooks[0], mh.ManagedHookConfig)
    assert merged.file.hooks[0].managed is not None
    assert merged.file.hooks[0].managed.grant_id == "g1"


def test_merge_without_native_and_same_binding_once(tmp_path: Path) -> None:
    node = _compiled()
    merged = mh.merge_managed_hooks(None, [(node, tmp_path, "g1"), (dict(node), tmp_path, "g1")], str(tmp_path))
    assert merged is not None
    assert len(merged.file.hooks) == 1
    assert mh.merge_managed_hooks(None, [], str(tmp_path)) is None


def test_merge_rejects_conflicts(tmp_path: Path) -> None:
    node = _compiled()
    changed = {**node, "args": ["--other"]}
    with pytest.raises(ManifestError):
        mh.merge_managed_hooks(None, [(node, tmp_path, "g1"), (changed, tmp_path, "g2")], str(tmp_path))
    with pytest.raises(ManifestError):
        mh.merge_managed_hooks(_native(tmp_path, node["id"]), [(node, tmp_path, "g1")], str(tmp_path))


def _target(tmp_path: Path) -> mh.ManagedTarget:
    (tmp_path / "hooks").mkdir()
    script = tmp_path / "hooks" / "format.py"
    script.write_bytes(b"print('x')\n")
    return mh.ManagedTarget(
        plugin_id="acme/tools",
        grant_id="g1",
        root=tmp_path,
        script="hooks/format.py",
        script_sha256=hashlib.sha256(b"print('x')\n").hexdigest(),
        direct=False,
        interpreter=None,
        args=("--fast",),
        env=(("API_TOKEN", {"env": "FORMAT_TOKEN", "prefix": "Bearer "}),),
        cwd="",
        fallback_cwd="/work",
        execution_scope="scope",
    )


def _hook(target: mh.ManagedTarget) -> mh.ManagedHookConfig:
    node = _compiled()
    return mh._build(node, target.root, target.grant_id, "/work")


def _effective(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    active: bool,
    counter: list[int] | None = None,
    bindings: dict[str, Any] | None = None,
) -> None:
    """Fake the resolver: *active* says whether g1 is in the effective, unmasked activation."""
    monkeypatch.setattr(mh, "get_platform", lambda: SimpleNamespace(config_dir=tmp_path))
    state = SimpleNamespace(
        generation="gen",
        revision=len(counter) if counter is not None else 0,
        resolve_scope=lambda kind, cwd: SimpleNamespace(scope_key="scope"),
    )
    monkeypatch.setattr(mh, "load_state", lambda _dir: state)
    monkeypatch.setattr(resolver, "load_state", lambda _dir: state)
    mh._VERIFIED.clear()
    grant = SimpleNamespace(grant_id="g1")

    def view(*_args: Any, **_kwargs: Any) -> SimpleNamespace:
        if counter is not None:
            counter.append(1)
        status = SimpleNamespace(
            plugin_id="acme/tools",
            status="active" if active else "masked",
            bindings=bindings or {},
            binding_grants=(grant,) if active else (),
            active_grants=(),
        )
        return SimpleNamespace(plugins=(status,))

    monkeypatch.setattr(mh, "resolve_scope_view", view)


def test_authorize_resolves_secret_only_at_dispatch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = _target(tmp_path)
    _effective(monkeypatch, tmp_path, active=True)
    hook = _hook(target)

    monkeypatch.delenv("FORMAT_TOKEN", raising=False)
    with pytest.raises(mh._Refused):
        mh._authorize(target, hook, {"cwd": "/work"})

    monkeypatch.setenv("FORMAT_TOKEN", "s3cret")
    derived = mh._authorize(target, hook, {"cwd": "/work"})
    assert derived.run.type == "command"
    assert derived.run.env["API_TOKEN"] == "Bearer s3cret"
    assert derived.run.args == ["--fast"]
    monkeypatch.setenv("UNDECLARED_API_KEY", "do-not-pass")
    runner = HookRunner(hooks_dir=tmp_path / "hooks")
    invocation = runner._build_invocation(derived, {"cwd": str(tmp_path)})
    try:
        assert invocation.env["API_TOKEN"] == "Bearer s3cret"
        assert "UNDECLARED_API_KEY" not in invocation.env
        assert "uv" not in invocation.cmd
    finally:
        invocation.payload_path.unlink()
        invocation.result_path.unlink()
    assert derived.run.argv[-1].endswith("format.py")


def test_authorize_refuses_masked_activation_and_changed_script(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _target(tmp_path)
    monkeypatch.setenv("FORMAT_TOKEN", "x")
    hook = _hook(target)

    _effective(monkeypatch, tmp_path, active=False)
    with pytest.raises(mh._Refused):
        mh._authorize(target, hook, {})

    _effective(monkeypatch, tmp_path, active=True)
    (tmp_path / "hooks" / "format.py").write_bytes(b"print('changed')\n")
    with pytest.raises(mh._Refused):
        mh._authorize(target, hook, {})


@pytest.mark.parametrize(
    ("bindings", "checks"), [({}, 1), ({"providers": {"acme/shared": {"inputs": {"file": "input.txt"}}}}, 2)]
)
def test_effective_check_is_cached_per_state_revision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bindings, checks
) -> None:
    target = _target(tmp_path)
    calls: list[int] = []
    _effective(monkeypatch, tmp_path, active=True, counter=calls, bindings=bindings)
    mh._verify_effective(target)
    mh._verify_effective(target)
    assert len(calls) == checks


async def test_manager_reports_refusal_instead_of_spawning(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _effective(monkeypatch, tmp_path, active=False)
    manager = mh.merge_managed_hooks(None, [(_compiled(), tmp_path, "g1")], str(tmp_path))
    assert manager is not None
    result = await manager._prepare_hook(manager.file.hooks[0], {"cwd": str(tmp_path)})
    assert isinstance(result, HookResult)
    assert result.exit_code is None
    assert "grant" in result.stderr


async def test_withdrawal_during_hook_authorization_prevents_launch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _target(tmp_path)
    _effective(monkeypatch, tmp_path, active=True)
    manager = mh.merge_managed_hooks(None, [(_compiled(), tmp_path, "g1")], str(tmp_path))
    assert manager is not None
    operation = HookOperation(subject="tool", session_id="s", tool_name="demo")
    prepare = manager._prepare_hook

    async def withdraw(hook: mh.HookConfig, payload: dict[str, Any]) -> mh.HookConfig:
        prepared = await prepare(hook, payload)
        assert isinstance(prepared, mh.HookConfig)
        operation.invalidate("hooks_closed", closing_hooks=True)
        return prepared

    launch = AsyncMock()
    monkeypatch.setattr(manager, "_prepare_hook", withdraw)
    monkeypatch.setattr(manager._runner, "run_and_wait", launch)
    decision = await manager.fire(
        HookEvent.BEFORE_TOOL_CALL, {"tool": {"name": "demo", "args": {}}}, operation=operation
    )
    assert decision.invalidated
    launch.assert_not_awaited()


def test_rebuild_replaces_managed_hooks_and_keeps_native(tmp_path: Path) -> None:
    first = mh.merge_managed_hooks(_native(tmp_path), [(_compiled(), tmp_path, "g1")], str(tmp_path))
    assert (
        mh.merge_managed_hooks(_native(tmp_path), [(_compiled(), tmp_path, "g1")], str(tmp_path), active=first) is first
    )
    second = mh.merge_managed_hooks(first, [(_compiled(), tmp_path, "g2")], str(tmp_path), active=first)
    assert second is not None and second is not first
    assert [h.id for h in second.file.hooks] == ["acme/tools:hook/format", "native"]
    assert isinstance(second.file.hooks[0], mh.ManagedHookConfig)
    assert second.file.hooks[0].managed is not None
    assert second.file.hooks[0].managed.grant_id == "g2"

    emptied = mh.merge_managed_hooks(second, [], str(tmp_path))
    assert emptied is not None
    assert [h.id for h in emptied.file.hooks] == ["native"]
    assert mh.merge_managed_hooks(None, [], str(tmp_path)) is None
    only_managed = mh.merge_managed_hooks(None, [(_compiled(), tmp_path, "g1")], str(tmp_path))
    empty = mh.merge_managed_hooks(only_managed, [], str(tmp_path))
    assert empty is not None and empty.file.hooks == []


def test_merge_orders_workdir_native_workdir_user_managed_user_native(tmp_path: Path) -> None:
    def native(hook_id: str) -> HooksFile:
        hook = mh.HookConfig(id=hook_id, event=HookEvent.BEFORE_TOOL_CALL, run=mh.HookRun(type="shell", shell="true"))
        return HooksFile(hooks=[hook], source=hook_id)

    file = merge_hooks_files(native("wd"), native("user"))
    manager = HookManager(file=file, hooks_dir=tmp_path / "hooks")
    user = {**_compiled(), "id": "acme/tools:u", "scope": "user"}
    workdir = {**_compiled(), "id": "acme/tools:w", "scope": "workdir"}
    merged = mh.merge_managed_hooks(manager, [(user, tmp_path, "g1"), (workdir, tmp_path, "g2")], str(tmp_path))
    assert merged is not None
    assert [h.id for h in merged.file.hooks] == ["wd", workdir["id"], user["id"], "user"]


@pytest.mark.parametrize("selection", ["inherited", "local", "replaced"])
def test_inherited_hook_blocks_until_workdir_reconfirms(tmp_path: Path, selection: str) -> None:
    from chrys.foundation.platform import get_platform
    from chrys.service.plugins.plan import apply_plan, plan_configure, plan_enable, plan_install, plan_uninstall
    from chrys.service.plugins.runtime import read_catalog

    bundle = tmp_path / "package"
    bundle.mkdir()
    (bundle / "icode.plugin.yaml").write_text(
        """plugin_api: 1
id: acme/format
version: 1.0.0
settings:
  strict: {type: boolean, default: false}
components:
  shortcut/check: {path: check.md}
  hook/format: {path: format.yaml, entry: format}
""",
        encoding="utf-8",
    )
    (bundle / "check.md").write_bytes(b"Check this.")
    (bundle / "format.yaml").write_bytes(HOOK_YAML)
    (bundle / "format.py").write_bytes(b"pass")
    directory = get_platform().config_dir
    pid = "acme/format"
    plan, source = plan_install(directory, str(bundle), scope="user", selected_roots=("shortcut/check",))
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    if selection == "inherited":
        plan = plan_configure(directory, pid, scope="workdir", primary_cwd=tmp_path, set_values={"strict": True})
    else:
        plan = plan_enable(directory, pid, scope="workdir", primary_cwd=tmp_path, selected_roots=("shortcut/check",))
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    if selection == "replaced":
        plan = plan_uninstall(directory, pid, scope="user")
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
        replacement = bundle.rename(tmp_path / "replacement")
        plan, source = plan_install(directory, str(replacement), scope="user", selected_roots=("shortcut/check",))
        apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    plan = plan_enable(directory, pid, scope="user", selected_roots=("shortcut/check", "hook/format"))
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    inherits_hook = selection != "local"
    assert ("*" in read_catalog(tmp_path).blocked) == inherits_hook
    plan = plan_enable(directory, pid, scope="workdir", primary_cwd=tmp_path)
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    catalog = read_catalog(tmp_path)
    assert bool(catalog.hooks) == inherits_hook
    assert not catalog.blocked


def test_selection_order_cannot_reorder_hooks() -> None:
    from chrys.service.plugins.bindings import Choices, compile_bindings
    from chrys.service.plugins.manifest import parse_package_manifest

    manifest = parse_package_manifest(
        {
            "icode.plugin.yaml": b"""plugin_api: 1
id: acme/hooks
version: 1.0.0
components:
  hook/b: {path: b.yaml, entry: b}
  hook/a: {path: a.yaml, entry: a}
""",
            "a.yaml": HOOK_YAML.replace(b"id: format", b"id: a"),
            "b.yaml": HOOK_YAML.replace(b"id: format", b"id: b"),
            "format.py": b"pass",
        }
    )
    graph = compile_bindings(manifest, "local", ("hook/a", "hook/b"), {}, Choices(), Choices())
    assert [node["component"] for node in graph["nodes"]] == ["hook/b", "hook/a"]


@pytest.mark.parametrize("change", ["mask", "mask_during_check", "replace_workdir", "replace_input"])
async def test_installed_hook_rechecks_authorization_before_each_run(
    tmp_path: Path, change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from chrys.foundation.platform import get_platform
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import apply_plan, plan_configure, plan_disable, plan_install
    from chrys.service.plugins.runtime import read_catalog

    bundle = tmp_path / "package"
    bundle.mkdir()
    (bundle / "icode.plugin.yaml").write_text(
        """plugin_api: 1
id: acme/format
version: 1.0.0
inputs:
  rules: {type: path, kind: dir, optional: true}
  python: {type: interpreter, optional: true}
components:
  hook/format: {path: format.yaml, entry: format}
bindings:
  hook/format:
    interpreter: {input: python}
    env: {RULES: {input: rules}}
    args: [before, {input: rules}, after]
""",
        encoding="utf-8",
    )
    (bundle / "format.yaml").write_bytes(HOOK_YAML)
    (bundle / "format.py").write_text(
        """import json,os
with open(os.environ["CHRYS_HOOK_RESULT"],"w",encoding="utf-8") as stream:
    json.dump({"action":"block","reason":"format required"},stream)
""",
        encoding="utf-8",
    )
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(bundle), scope="user", selected_roots=("hook/format",))
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    rules = tmp_path / "rules"
    if change == "replace_input":
        rules.mkdir()
        edit = BindingEdit(inputs={"rules": str(rules)})
        configure = plan_configure(directory, "acme/format", scope="user", bindings=edit)
        apply_plan(directory, configure, confirm_digest=configure.plan_digest)
    work = tmp_path / "work"
    work.mkdir()
    hooks = read_catalog(work).hooks
    expected = ["before", str(rules), "after"] if change == "replace_input" else ["before", "after"]
    assert hooks[0][0]["args"] == expected
    manager = mh.merge_managed_hooks(None, hooks, str(work))
    assert manager is not None
    payload = {"tool": {"name": "demo", "args": {}}, "cwd": str(work)}
    first = await manager.fire(HookEvent.BEFORE_TOOL_CALL, payload)
    assert first.blocked and "format required" in first.block_reason
    if change in ("mask", "mask_during_check"):
        mask = plan_disable(directory, "acme/format", scope="workdir", primary_cwd=work)
        if change == "mask":
            apply_plan(directory, mask, confirm_digest=mask.plan_digest)
        else:
            digest = mh._digest

            def mask_while_hashing(path: Path) -> str:
                apply_plan(directory, mask, confirm_digest=mask.plan_digest)
                return digest(path)

            monkeypatch.setattr(mh, "_digest", mask_while_hashing)
    elif change == "replace_input":
        rules.rename(tmp_path / "old-rules")
        rules.mkdir()
    else:
        work.rename(tmp_path / "old-work")
        work.mkdir()
        # A fresh build can still inherit the user hook, but the old one cannot follow the path.
        assert read_catalog(work).hooks
    later = await manager.fire(HookEvent.BEFORE_TOOL_CALL, payload)
    assert later.blocked and "format required" not in later.block_reason
    if change != "replace_workdir":
        assert not read_catalog(work).hooks


def _enable_submit_hook(root: Path) -> Path:
    from chrys.foundation.platform import get_platform
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import apply_plan, plan_configure, plan_install

    package = root / "package"
    package.mkdir()
    (package / "icode.plugin.yaml").write_text(
        """plugin_api: 1
id: acme/format
version: 1.0.0
inputs:
  rules: {type: path, kind: file, optional: true}
components:
  hook/format: {path: format.yaml, entry: format}
bindings:
  hook/format: {args: [{input: rules}]}
""",
        encoding="utf-8",
    )
    (package / "format.yaml").write_bytes(HOOK_YAML.replace(b"before_tool_call", b"user_prompt_submit"))
    (package / "format.py").write_bytes(b"raise SystemExit(2)")
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user", selected_roots=("hook/format",))
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    rules = root / "rules.txt"
    rules.write_text("check", encoding="utf-8")
    edit = BindingEdit(inputs={"rules": str(rules)})
    plan = plan_configure(directory, "acme/format", scope="user", bindings=edit)
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    return rules


@pytest.mark.parametrize("action", ["rollback", "question", "queued"])
async def test_new_submit_hook_is_checked_on_a_running_native_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str
) -> None:
    import asyncio
    from functools import partial

    from chrys.foundation.events.types import InvocationSideQuestionFailed, SideQuestionRequested, UserRollback
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.orchestration.engine import side_questions
    from chrys.orchestration.engine.assembly import assemble_agent_engine
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.rollback_spec import SpecClient, answer, ask
    from tests.support.workspace_engine import start_workspace_engine

    engine = await start_workspace_engine(
        partial(assemble_agent_engine, surface=SessionSurface.TUI),
        monkeypatch,
        tmp_path,
        store=JsonFileStateStore(tmp_path / "sessions"),
        client=SpecClient([answer("hello")]),
    )
    try:
        if action == "rollback":
            await ask(engine, "first")
            saved = engine.session.session_dir / "session.json"
            before = saved.read_bytes()
            assert not engine.current.has_plugin_bindings()
            rules = await asyncio.to_thread(_enable_submit_hook, tmp_path)
            rules.unlink()
            event = UserRollback(target_turn=0, revert_changes=False)
            await engine.event_bus.publish(event, raise_handler_errors=True)
            assert not event.result.committed
            assert saved.read_bytes() == before and engine.current.loaded is not None
            return

        failed = AsyncMock()
        await engine.event_bus.subscribe(InvocationSideQuestionFailed, failed)
        started, release = asyncio.Event(), asyncio.Event()

        async def respond(*args, **kwargs):
            started.set()
            await release.wait()
            return "answer"

        model = AsyncMock(side_effect=respond)
        monkeypatch.setattr(side_questions, "answer_side_question", model)
        if action == "queued":
            first = SideQuestionRequested(session_id=engine.session_id, request_id="q1", question="first")
            await engine.event_bus.publish(first, raise_handler_errors=True)
            await started.wait()
        question = SideQuestionRequested(
            session_id=engine.session_id,
            request_id="q2",
            question="second",
            thread_id="q1" if action == "queued" else "",
        )
        if action == "queued":
            await engine.event_bus.publish(question, raise_handler_errors=True)
            assert question.queued
        await asyncio.to_thread(_enable_submit_hook, tmp_path)
        release.set()
        if action == "question":
            await engine.event_bus.publish(question, raise_handler_errors=True)
        while engine._side_questions._run_tasks:
            await asyncio.gather(*engine._side_questions._run_tasks)
        assert model.await_count == (1 if action == "queued" else 0)
        failed.assert_awaited_once()
        assert "reload" in failed.await_args.args[0].reason.lower()
    finally:
        await engine.shutdown()


@pytest.mark.parametrize("target", [0, 1, "clear", "new", "restore"])
async def test_session_transition_checks_native_and_managed_hook_ids_before_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: int | str
) -> None:
    import asyncio
    from functools import partial

    from chrys.foundation.events.types import SessionClear, SessionNew, SessionRestore, UserRollback
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.foundation.platform import get_platform
    from chrys.orchestration.engine.assembly import assemble_agent_engine
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.rollback_spec import SpecClient, answer, ask
    from tests.support.workspace_engine import start_workspace_engine

    hooks = get_platform().config_dir / "hooks"
    hooks.mkdir(parents=True, exist_ok=True)
    (hooks / "hooks.yaml").write_bytes(HOOK_YAML.replace(b"id: format", b"id: acme/format:hook/format"))
    store = JsonFileStateStore(tmp_path / "sessions")
    engine = await start_workspace_engine(
        partial(assemble_agent_engine, surface=SessionSurface.TUI),
        monkeypatch,
        tmp_path,
        store=store,
        client=SpecClient([answer("ok"), answer("ok")]),
    )
    try:
        await ask(engine, "one")
        await ask(engine, "two")
        saved = engine.session.session_dir / "session.json"
        before = saved.read_bytes()
        await asyncio.to_thread(_enable_submit_hook, tmp_path)
        if target == "clear":
            event = SessionClear(session_id=engine.session_id)
        elif target == "new":
            event = SessionNew()
        elif target == "restore":
            from tests.orchestration.engine._recovery_helpers import _seed_restorable_session

            await _seed_restorable_session(
                store, agent_profile=engine.session.agent_profile.name, primary_cwd=str(tmp_path)
            )
            event = SessionRestore(session_id="restore_me")
        else:
            event = UserRollback(target_turn=target, revert_changes=False)
        runtime = engine.current.loaded
        await engine.event_bus.publish(event, raise_handler_errors=True)
        assert not event.result.committed
        assert engine.current.loaded is runtime
        assert event.result.error and "acme/format:hook/format" in event.result.error.message
        assert saved.read_bytes() == before and engine.session.turn_number == 2
    finally:
        await engine.shutdown()


@pytest.mark.parametrize(
    ("action", "enable_hooks"),
    [
        ("clear", True),
        ("clear", False),
        ("new", True),
        ("new", False),
        ("reset", True),
        ("reset", False),
        ("reset_retry", True),
        ("reset_preview", True),
    ],
)
async def test_replaced_workspace_checks_incoming_hook_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, action: str, enable_hooks: bool
) -> None:
    from chrys.foundation.config.process_env import freeze_process_env
    from chrys.foundation.config.settings_store import load_settings
    from chrys.foundation.config.user_settings import user_settings_path
    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import SessionClear, SessionNew, UserRollback, Warning
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.event_capture import capture_event_sequence
    from tests.support.rollback_spec import PROFILE, SpecClient, answer, ask
    from tests.support.workspace_engine import mock_workspace_runtime

    root = tmp_path / "project"
    root.mkdir()
    config = user_settings_path()
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text(f"workdir:\n  hooks_enabled: {str(not enable_hooks).lower()}\n", encoding="utf-8")
    freeze_process_env()
    with monkeypatch.context() as startup:
        _, agents, models = mock_workspace_runtime(startup, SpecClient([answer("ok")]))
        engine = agent_engine(
            EventBus(),
            loaded_settings=load_settings(workdir=root),
            agent_registry=agents,
            model_registry=models,
            state_store=JsonFileStateStore(tmp_path / "sessions"),
            surface=SessionSurface.TUI,
        )
        await engine.start(PROFILE, workspace=Workspace.from_cwd(str(root)))
        await ask(engine, "keep this session")
    assert engine.settings.workdir_hooks_enabled is not enable_hooks
    sid = engine.session_id
    saved = engine.session.session_dir / "session.json"
    before = saved.read_bytes()
    runtime = engine.current.loaded
    _enable_submit_hook(tmp_path)
    root.rename(tmp_path / "previous")
    hooks = root / ".chrys" / "hooks"
    hooks.mkdir(parents=True)
    (hooks / "hooks.yaml").write_bytes(HOOK_YAML.replace(b"id: format", b"id: acme/format:hook/format"))
    config.write_text(f"workdir:\n  hooks_enabled: {str(enable_hooks).lower()}\n", encoding="utf-8")

    if action == "reset_preview":
        from chrys.service.mutations.types import MutationOp, MutationSource
        from tests.support.symlinks import symlink_or_skip

        # Restoring this user file would enable the conflict. The rejected
        # preview must never become the recovery document for a later read.
        path = root / "preferences.yaml"
        config.rename(path)
        symlink_or_skip(config, path)
        tracker = engine.session.mutation_tracker
        tracker.start_turn(1)
        change = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
        assert change is not None
        path.write_bytes(b"workdir: {hooks_enabled: false}\n")
        tracker.record_after(change)
        assert not load_settings().settings.workdir_hooks_enabled
        event = UserRollback(target_turn=0, session_id=sid, revert_changes=True, selected_paths=[str(path)])
    elif action in ("reset", "reset_retry"):
        event = UserRollback(target_turn=0, session_id=sid, revert_changes=False)
    else:
        event = SessionClear(session_id=sid) if action == "clear" else SessionNew()
    with patch("chrys.orchestration.engine.session_lifecycle.load_settings", wraps=load_settings) as load:
        if action == "reset_retry":
            # A second read would enable the conflicting hook after deletion.
            load.side_effect = [OSError("read failed"), load_settings(workdir=root)]
        async with capture_event_sequence(engine.event_bus, Warning) as events:
            await engine.event_bus.publish(event, raise_handler_errors=True)
        load.assert_called_once()
    if action == "reset_retry":
        assert event.result.committed and event.result.error is None
        assert engine.session.turn_number == 0
        assert engine.settings.workdir_hooks_enabled is not enable_hooks
        assert [(w.code, w.session_id) for w in events if w.code == "settings_workdir_config_read_failed"] == [
            ("settings_workdir_config_read_failed", sid)
        ]
    elif enable_hooks:
        assert not event.result.committed
        assert event.result.error and "acme/format:hook/format" in event.result.error.message
        assert engine.current.loaded is runtime and engine.session.guard.owns(sid)
        assert saved.read_bytes() == before
        if action == "reset_preview":
            assert config.read_bytes() == b"workdir: {hooks_enabled: false}\n"
            config.write_bytes(b"broken: [")
            assert not load_settings().settings.workdir_hooks_enabled
    else:
        assert event.result.committed and event.result.error is None
        assert (engine.session_id == sid) is (action == "reset")
        assert not engine.settings.workdir_hooks_enabled


def test_rollback_checks_only_enabled_workdir_hooks(tmp_path: Path) -> None:
    hooks = tmp_path / ".chrys" / "hooks"
    hooks.mkdir(parents=True)
    (hooks / "hooks.yaml").write_bytes(HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format"))
    managed = [(_compiled(), tmp_path, "grant")]
    mh.check_rollback_hooks(managed, str(tmp_path), workdir_hooks_enabled=False)
    with pytest.raises(ManifestError, match="acme/tools:hook/format"):
        mh.check_rollback_hooks(managed, str(tmp_path), workdir_hooks_enabled=True)


@pytest.mark.parametrize("target", [0, 1])
@pytest.mark.parametrize(
    "scenario",
    [
        "remove_input",
        "keep_input",
        "restore_input",
        "directory_input",
        "removed_after_shell",
        "restore_conflict",
        "remove_conflict",
        "hardlink_conflict",
        "hardlink_split",
        "settings_conflict",
    ],
)
async def test_rollback_checks_selected_files_before_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_engine, target: int, scenario: str
) -> None:
    import asyncio

    from chrys.foundation.events.bus import EventBus
    from chrys.foundation.events.types import UserRollback
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.foundation.models.workspace import Workspace
    from chrys.service.mutations.types import MutationOp, MutationSource
    from chrys.service.state.store import JsonFileStateStore
    from tests.support.rollback_spec import PROFILE, SpecClient, answer, ask
    from tests.support.workspace_engine import freeze_workspace_settings, mock_workspace_runtime

    loaded, agents, models = mock_workspace_runtime(monkeypatch, SpecClient([answer("one"), answer("two")]))
    loaded = replace(loaded, settings=replace(loaded.settings, workdir_hooks_enabled=scenario != "settings_conflict"))
    freeze_workspace_settings(monkeypatch, loaded)
    engine = agent_engine(
        EventBus(),
        loaded_settings=loaded,
        agent_registry=agents,
        model_registry=models,
        state_store=JsonFileStateStore(tmp_path / "sessions"),
        surface=SessionSurface.TUI,
    )
    await engine.start(PROFILE, workspace=Workspace.from_cwd(str(tmp_path)))
    await ask(engine, "one")
    await ask(engine, "two")
    saved = engine.session.session_dir / "session.json"
    before = saved.read_bytes()
    tracker = engine.session.mutation_tracker
    tracker.start_turn(2)
    sibling = None
    if scenario == "removed_after_shell":
        from chrys.service.mutations.pipeline import finalize_mutation_tracking, prepare_mutation_tracking

        path = await asyncio.to_thread(_enable_submit_hook, tmp_path)
        ctx = await prepare_mutation_tracking(
            tracker, "bash", {"command": "printf changed > rules.txt"}, "shell", True, str(tmp_path)
        )
        path.write_bytes(b"changed")
        await finalize_mutation_tracking(tracker, ctx, "shell")
        path.unlink()
        assert str(path) in tracker.get_rollback_plan_for_turns({2}).paths
        event = UserRollback(target_turn=target, revert_changes=True, selected_paths=[str(path)])
        await engine.event_bus.publish(event, raise_handler_errors=True)
        assert not event.result.committed
        assert event.result.error and "Managed plugin authorization" in event.result.error.message
        assert engine.current.loaded is not None
        assert saved.read_bytes() == before and engine.session.turn_number == 2
        assert not path.exists()
        return
    if scenario in {"restore_input", "directory_input"}:
        path = await asyncio.to_thread(_enable_submit_hook, tmp_path)
        change = tracker.record(str(path), MutationOp.DELETE, MutationSource.EDIT_FILE, "delete")
        path.unlink()
    elif scenario.endswith("input"):
        path = tmp_path / "rules.txt"
        change = tracker.record(str(path), MutationOp.CREATE, MutationSource.WRITE_FILE, "write")
        await asyncio.to_thread(_enable_submit_hook, tmp_path)
    else:
        await asyncio.to_thread(_enable_submit_hook, tmp_path)
        path = tmp_path / ".chrys" / "hooks" / "hooks.yaml"
        path.parent.mkdir(parents=True, exist_ok=True)
        conflict = HOOK_YAML.replace(b"id: format", b"id: acme/format:hook/format")
        old, new = (conflict, HOOK_YAML) if scenario != "remove_conflict" else (HOOK_YAML, conflict)
        path.write_bytes(old)
        if scenario == "settings_conflict":
            from chrys.foundation.config.process_env import freeze_process_env
            from chrys.foundation.config.settings_store import load_settings
            from chrys.foundation.config.user_settings import user_settings_path
            from tests.support.symlinks import symlink_or_skip

            path = tmp_path / "config.yaml"
            old, new = b"workdir: {hooks_enabled: true}\n", b"workdir: {hooks_enabled: false}\n"
            path.write_bytes(old)
            symlink_or_skip(user_settings_path(), path)
            freeze_process_env()
            monkeypatch.setattr("chrys.orchestration.engine.session_lifecycle.load_settings", load_settings)
        if scenario in {"hardlink_conflict", "hardlink_split"}:
            alias = tmp_path / "team.yaml"
            alias.hardlink_to(path)
            if scenario == "hardlink_conflict":
                sibling = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "sibling")
                assert sibling is not None
            path = alias
        change = tracker.record(str(path), MutationOp.MODIFY, MutationSource.EDIT_FILE, "edit")
        path.write_bytes(new)
    assert change is not None
    tracker.record_after(change)
    if scenario == "directory_input":
        path.mkdir()
    current = path.read_bytes() if path.is_file() else None
    selected = [] if scenario == "keep_input" else [str(path)]
    if sibling is not None:
        tracker.record_after(sibling)
        selected.append(sibling.path)
    event = UserRollback(target_turn=target, revert_changes=True, selected_paths=selected)
    await engine.event_bus.publish(event, raise_handler_errors=True)
    if scenario in {"remove_input", "directory_input", "restore_conflict", "hardlink_conflict"} or (
        scenario == "settings_conflict" and target == 1
    ):
        assert not event.result.committed
        assert event.result.error
        assert saved.read_bytes() == before and engine.session.turn_number == 2
        assert path.is_dir() if scenario == "directory_input" else path.read_bytes() == current
    else:
        assert event.result.committed and not event.result.error
        assert engine.session.turn_number == target
        if scenario == "settings_conflict":
            assert path.read_bytes() == b"workdir: {hooks_enabled: true}\n"
        elif scenario == "hardlink_split":
            hook = tmp_path / ".chrys" / "hooks" / "hooks.yaml"
            assert path.read_bytes() == conflict and hook.read_bytes() == HOOK_YAML
            assert not path.samefile(hook)
        else:
            assert path.read_bytes() == (HOOK_YAML if scenario == "remove_conflict" else b"check")


def test_rollback_checks_linked_hook_and_input_targets(tmp_path: Path) -> None:
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.platform import get_platform
    from chrys.service.plugins.bindings import BindingEdit
    from chrys.service.plugins.plan import apply_plan, plan_configure
    from chrys.service.plugins.runtime import check_session_profiles
    from chrys.service.profiles.agents.schema import AgentProfile
    from tests.support.symlinks import symlink_or_skip

    rules = _enable_submit_hook(tmp_path)
    data = tmp_path / "data"
    data.mkdir()
    link = tmp_path / "current"
    symlink_or_skip(link, data, target_is_directory=True)
    symlink_or_skip(data / rules.name, rules)
    directory = get_platform().config_dir
    edit = BindingEdit(inputs={"rules": str(link / rules.name)})
    plan = plan_configure(directory, "acme/format", scope="user", bindings=edit)
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    for snapshot in (
        FileSnapshot(str(link), 2, existed=False),
        FileSnapshot(str(data / rules.name), 2, existed=True, content_hash="ordinary"),
    ):
        files = RollbackFiles([(snapshot.path, snapshot)], {}, lambda _: None)
        with pytest.raises(ValueError, match="rules"):
            check_session_profiles(str(tmp_path), AgentProfile(name="Code"), None, None, Settings(), files=files)

    hooks = tmp_path / ".chrys" / "hooks"
    hooks.mkdir(parents=True)
    target = tmp_path / "source.yaml"
    target.write_bytes(HOOK_YAML)
    symlink_or_skip(hooks / "hooks.yaml", target)
    restored = FileSnapshot(str(target), 2, existed=True, content_hash="backup")
    conflict = HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format")
    files = RollbackFiles([(str(target), restored)], {}, lambda _: conflict)
    with pytest.raises(ManifestError, match="acme/tools:hook/format"):
        mh.check_rollback_hooks(
            [(_compiled(), tmp_path, "grant")], str(tmp_path), workdir_hooks_enabled=True, files=files
        )

    # Restoring the directory link also changes which native hooks are visible.
    linked = tmp_path / "other"
    linked.mkdir()
    (linked / "hooks.yaml").write_bytes(conflict)
    (hooks / "hooks.yaml").unlink()
    hooks.rmdir()
    restored = FileSnapshot(str(hooks), 2, existed=True, content_hash="link", is_symlink=True)
    files = RollbackFiles([(str(hooks), restored)], {"link": os.fsencode(linked)}, lambda _: None)
    with pytest.raises(ManifestError, match="acme/tools:hook/format"):
        mh.check_rollback_hooks(
            [(_compiled(), tmp_path, "grant")], str(tmp_path), workdir_hooks_enabled=True, files=files
        )

    # A file replacing the parent directory is never itself a hooks file.
    restored = FileSnapshot(str(hooks), 2, existed=True, content_hash="file")
    files = RollbackFiles([(str(hooks), restored)], {"file": conflict}, lambda _: None)
    mh.check_rollback_hooks([(_compiled(), tmp_path, "grant")], str(tmp_path), workdir_hooks_enabled=True, files=files)


def test_rollback_removing_preferred_hook_file_checks_next_candidate(tmp_path: Path) -> None:

    hooks = tmp_path / ".chrys" / "hooks"
    hooks.mkdir(parents=True)
    preferred = hooks / "hooks.yaml"
    preferred.write_bytes(HOOK_YAML)
    (hooks / "hooks.yml").write_bytes(HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format"))
    removed = FileSnapshot(str(preferred), 2, existed=False)
    files = RollbackFiles([(removed.path, removed)], {}, lambda _: None)
    with pytest.raises(ManifestError, match="acme/tools:hook/format"):
        mh.check_rollback_hooks(
            [(_compiled(), tmp_path, "grant")], str(tmp_path), workdir_hooks_enabled=True, files=files
        )


@pytest.mark.skipif(os.name == "nt", reason="POSIX symlink traversal through a missing directory")
@pytest.mark.parametrize("link_target", ["missing/../base.yaml", "base.yaml/", "base.yaml/."])
def test_rollback_skips_dangling_hook_link(tmp_path: Path, link_target: str) -> None:

    hooks = tmp_path / ".chrys" / "hooks"
    hooks.mkdir(parents=True)
    (hooks / "base.yaml").write_bytes(HOOK_YAML)
    os.symlink(link_target, hooks / "hooks.yaml")
    assert not (hooks / "hooks.yaml").exists()
    lower = hooks / "hooks.yml"
    restored = FileSnapshot(str(lower), 2, existed=True, content_hash="backup")
    conflict = HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format")
    files = RollbackFiles([(str(lower), restored)], {"backup": conflict}, lambda _: None)
    with pytest.raises(ManifestError, match="acme/tools:hook/format"):
        mh.check_rollback_hooks(
            [(_compiled(), tmp_path, "grant")], str(tmp_path), workdir_hooks_enabled=True, files=files
        )


def test_rollback_allows_revisiting_a_directory_link(tmp_path: Path) -> None:
    from tests.support.symlinks import symlink_or_skip

    version = tmp_path / "v1"
    version.mkdir()
    current = tmp_path / "current"
    symlink_or_skip(current, version, target_is_directory=True)
    symlink_or_skip(version / "a", current / "b")
    (version / "b").write_bytes(HOOK_YAML)
    files = RollbackFiles([], {}, lambda _: None)
    assert files.resolve(current / "a") == ((current / "a").resolve(strict=True), None)


def test_rollback_hard_links_project_only_selected_names(tmp_path: Path) -> None:
    from chrys.service.mutations.store import SnapshotStore

    store = SnapshotStore(tmp_path / "session")
    hook = tmp_path / "hooks.yaml"
    hook.write_bytes(HOOK_YAML)
    alias = tmp_path / "team.yaml"
    alias.hardlink_to(hook)
    backup = store.save(str(alias), 2)
    hook.write_bytes(b"new")
    files = RollbackFiles([(backup.path, backup)], {}, store.read_content)
    assert files.read_bytes(hook) == b"new"
    assert files.read_bytes(alias) == HOOK_YAML
    assert store.restore(backup).outcome == RestoreOutcome.APPLIED
    assert hook.read_bytes() == b"new" and alias.read_bytes() == HOOK_YAML
    assert not hook.samefile(alias)


@pytest.mark.parametrize("kind", ["file", "symlink", "deletion"])
def test_rollback_keeps_real_directory(tmp_path: Path, kind: str) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from tests.support.symlinks import symlink_or_skip

    store = SnapshotStore(tmp_path / "session")
    path = tmp_path / "rules.txt"
    if kind == "file":
        path.write_bytes(b"check")
    elif kind == "symlink":
        symlink_or_skip(path, tmp_path / "target")
    snap = store.save(str(path), 2)
    path.unlink(missing_ok=True)
    path.mkdir()
    files = RollbackFiles([(snap.path, snap)], {}, store.read_content)
    assert files.resolve(path) == (path.resolve(), None)
    assert store.restore(snap).outcome == RestoreOutcome.FAILED
    assert path.is_dir()


@pytest.mark.parametrize("scenario", ["delete_first", "child_first", "case_alias", "hardlink_with_blocked_sibling"])
def test_rollback_hook_preflight_matches_restore_order(tmp_path: Path, scenario: str) -> None:
    from chrys.service.mutations.store import SnapshotStore

    store = SnapshotStore(tmp_path / "session")
    hooks = tmp_path / ".chrys" / "hooks"
    hook = hooks / "hooks.yaml"
    hooks.mkdir(parents=True)
    hook.write_bytes(HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format"))
    if scenario == "hardlink_with_blocked_sibling":
        alias = tmp_path / "team.yaml"
        alias.hardlink_to(hook)
        docs = tmp_path / "docs"
        docs.mkdir()
        readme = docs / "readme.md"
        readme.write_bytes(b"readme")
        entries = [store.save(str(alias), 2), store.save(str(readme), 2)]
        hook.write_bytes(HOOK_YAML)
        readme.unlink()
        docs.rmdir()
        docs.touch()
        expected = [RestoreOutcome.APPLIED, RestoreOutcome.FAILED]
    else:
        child = store.save(str(hook), 2)
        hook.unlink()
        hooks.rmdir()
        parent = store.save(str(hooks), 2)
        hooks.touch()
        if scenario == "case_alias":
            alias = hooks.with_name("Hooks")
            if not alias.exists():
                pytest.skip("requires a case-insensitive volume")
            child = replace(child, path=str(alias / hook.name.upper()))
        entries = [child, parent] if scenario == "child_first" else [parent, child]
        expected = [
            RestoreOutcome.FAILED if scenario == "child_first" else RestoreOutcome.APPLIED,
            RestoreOutcome.APPLIED,
        ]

    def check(files: RollbackFiles | None) -> None:
        managed = [(_compiled(), tmp_path, "grant")]
        if scenario in ("child_first", "hardlink_with_blocked_sibling"):
            mh.check_rollback_hooks(managed, str(tmp_path), workdir_hooks_enabled=True, files=files)
        else:
            with pytest.raises(ManifestError, match="acme/tools:hook/format"):
                mh.check_rollback_hooks(managed, str(tmp_path), workdir_hooks_enabled=True, files=files)

    check(RollbackFiles([(snap.path, snap) for snap in entries], {}, store.read_content))
    assert [store.restore(snap).outcome for snap in entries] == expected
    check(None)


def test_rollback_recreated_parent_does_not_follow_old_directory_link(tmp_path: Path) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.plugins.bindings import _pin_input
    from tests.support.symlinks import symlink_or_skip

    store = SnapshotStore(tmp_path / "session")
    parent = tmp_path / "rules"
    remove = store.save(str(parent), 2)
    parent.mkdir()
    path = parent / "check"
    path.write_bytes(b"check")
    backup = store.save(str(path), 2)
    expected = _pin_input(InputSpec("rules", "path"), str(path))
    path.unlink()
    parent.rmdir()
    old = tmp_path / "other"
    old.mkdir()
    (old / path.name).write_bytes(b"other")
    (old / path.name).chmod(0o755)
    symlink_or_skip(parent, old, target_is_directory=True)

    files = RollbackFiles([(remove.path, remove), (backup.path, backup)], {}, store.read_content)
    assert _pin_input(InputSpec("rules", "path"), str(path), files=files) == expected
    if os.name != "nt":
        with pytest.raises(ManifestError):
            _pin_input(InputSpec("py", "interpreter"), str(path), files=files)
    assert store.restore(remove).outcome == RestoreOutcome.APPLIED
    assert store.restore(backup).outcome == RestoreOutcome.APPLIED
    assert _pin_input(InputSpec("rules", "path"), str(path)) == expected


def test_rollback_refuses_to_recreate_a_hard_link_via_parent_alias(tmp_path: Path) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from tests.support.symlinks import symlink_or_skip

    store = SnapshotStore(tmp_path / "session")
    folder = tmp_path / "team"
    folder.mkdir()
    alias = tmp_path / "alias"
    symlink_or_skip(alias, folder, target_is_directory=True)
    path = folder / "hooks.yaml"
    remove = store.save(str(path), 2)
    path.write_bytes(b"new")
    backup = store.save(str(alias / path.name), 2)
    path.write_bytes(b"old")
    other = tmp_path / "hooks.yaml"
    other.hardlink_to(path)
    files = RollbackFiles([(remove.path, remove), (backup.path, backup)], {}, store.read_content)
    assert files.resolve(other) == (other.resolve(), None)
    assert files.resolve(path) is None
    assert store.restore(remove).outcome == RestoreOutcome.APPLIED
    assert store.restore(backup).outcome == RestoreOutcome.FAILED
    assert other.read_bytes() == b"old" and not path.exists()


@pytest.mark.parametrize("action", ["overwrite", "recreate", "retarget"])
def test_rollback_binding_spelling_matches_restored_file(tmp_path: Path, action: str) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.plugins.bindings import _pin_input
    from tests.support.symlinks import symlink_or_skip

    store = SnapshotStore(tmp_path / "session")
    rules = tmp_path / "rules.txt"
    alias = tmp_path / "Rules.txt"
    rules.write_bytes(b"before")
    if not alias.exists():
        pytest.skip("requires a case-insensitive volume")
    source = rules
    snapshots = [store.save(str(alias), 2)]
    if action == "retarget":
        source = tmp_path / "link"
        symlink_or_skip(source, alias)
        snapshots = [store.save(str(rules), 2), store.save(str(source), 2)]
        source.unlink()
        symlink_or_skip(source, rules)
    rules.write_bytes(b"after")
    spec = InputSpec("rules", "path")
    before = _pin_input(spec, str(source))
    if action == "recreate":
        rules.unlink()
    files = RollbackFiles([(s.path, s) for s in snapshots], {}, store.read_content)
    planned = _pin_input(spec, str(source), files=files)
    for snapshot in snapshots:
        assert store.restore(snapshot).outcome == RestoreOutcome.APPLIED
    assert planned == _pin_input(spec, str(source))
    if os.name == "posix":
        assert (planned != before) == (action == "retarget")


@pytest.mark.parametrize("through_link", [False, True])
def test_rollback_hook_conflict_through_directory_junction(tmp_path: Path, through_link: bool) -> None:
    from tests.support.symlinks import junction_or_skip, symlink_or_skip

    shared = tmp_path / "shared"
    shared.mkdir()
    hooks = tmp_path / ".chrys" / "hooks"
    hooks.parent.mkdir()
    if os.name == "nt":
        junction_or_skip(hooks, shared)
    else:
        symlink_or_skip(hooks, shared, target_is_directory=True)
    path = shared / "hooks.yaml"
    path.write_bytes(HOOK_YAML)
    selected = hooks / path.name if through_link else path
    backup = FileSnapshot(str(selected), 2, existed=True, content_hash="backup")
    conflict = HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format")
    files = RollbackFiles([(backup.path, backup)], {"backup": conflict}, lambda _: None)
    managed = [(_compiled(), tmp_path, "grant")]
    # Restore refuses a redirected parent, but hook discovery still follows it to a directly restored file.
    if through_link:
        assert files.read_bytes(path) == HOOK_YAML
        mh.check_rollback_hooks(managed, str(tmp_path), workdir_hooks_enabled=True, files=files)
    else:
        assert files.read_bytes(path) == conflict
        with pytest.raises(ManifestError, match="acme/tools:hook/format"):
            mh.check_rollback_hooks(managed, str(tmp_path), workdir_hooks_enabled=True, files=files)


@pytest.mark.skipif(os.name != "posix", reason="POSIX double-slash root")
def test_rollback_double_slash_input_matches_selected_file(tmp_path: Path) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.plugins.bindings import _pin_input

    if not os.path.samefile("/", "//"):
        pytest.skip("distinct double-slash root")
    store = SnapshotStore(tmp_path / "session")
    rules = tmp_path.resolve() / "rules.txt"
    remove = store.save(str(rules), 2)
    rules.write_bytes(b"rules")
    backup = store.save(str(rules), 2)
    spec = InputSpec("rules", "path")
    value = "/" + str(rules)
    expected = _pin_input(spec, value)
    with pytest.raises(ManifestError, match="rules"):
        _pin_input(spec, value, files=RollbackFiles([(remove.path, remove)], {}, store.read_content))
    rules.unlink()
    assert _pin_input(spec, value, files=RollbackFiles([(backup.path, backup)], {}, store.read_content)) == expected


def test_rollback_input_dotdot_matches_normal_binding(tmp_path: Path) -> None:
    from chrys.service.plugins.bindings import _pin_input

    (tmp_path / "rules.txt").write_bytes(b"rules")
    value = str(tmp_path / "missing" / ".." / "rules.txt")
    unrelated = FileSnapshot(str(tmp_path / "other"), 2, existed=False)
    files = RollbackFiles([(unrelated.path, unrelated)], {}, lambda _: None)
    spec = InputSpec("rules", "path")
    if os.name == "nt":
        extended = "\\\\?\\UNC\\" + value[2:] if value.startswith("\\\\") else "\\\\?\\" + value
        for path in (value, extended):
            assert _pin_input(spec, path, files=files) == _pin_input(spec, path)
    else:
        with pytest.raises(ManifestError):
            _pin_input(spec, value, files=files)


@pytest.mark.parametrize("same_content", [True, False])
def test_rollback_junction_keeps_first_created_filename(tmp_path: Path, same_content: bool) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.plugins.bindings import _pin_input
    from tests.support.symlinks import junction_or_skip

    store = SnapshotStore(tmp_path / "session")
    first = tmp_path / "A" / "Rules.txt"
    second = tmp_path / "B" / "rules.txt"
    first.parent.mkdir()
    second.parent.mkdir()
    first.write_bytes(b"first")
    if not first.with_name(second.name).exists():
        pytest.skip("requires a case-insensitive directory")
    second.write_bytes(b"first" if same_content else b"second")
    snapshots = [store.save(str(path), 2) for path in (first, second)]
    first.unlink()
    second.unlink()
    second.parent.rmdir()
    junction_or_skip(second.parent, first.parent)
    files = RollbackFiles([(s.path, s) for s in snapshots], {}, store.read_content)
    spec = InputSpec("rules", "path")
    planned = _pin_input(spec, str(first), files=files)
    assert store.restore(snapshots[0]).outcome == RestoreOutcome.APPLIED
    assert store.restore(snapshots[1]).outcome == RestoreOutcome.FAILED
    assert first.read_bytes() == b"first"
    assert planned == _pin_input(spec, str(first))


@pytest.mark.skipif(os.name == "nt", reason="POSIX link traversal limits")
@pytest.mark.parametrize("hops", [32, 33, 40, 41])
def test_rollback_hook_precedence_matches_link_limit(tmp_path: Path, hops: int) -> None:

    hooks = tmp_path.resolve() / ".chrys" / "hooks"
    hooks.mkdir(parents=True)
    target = hooks / "base.yaml"
    target.write_bytes(HOOK_YAML)
    for i in range(hops):
        link = hooks / ("hooks.yaml" if i == hops - 1 else f"link-{i}")
        link.symlink_to(target.name)
        target = link
    lower = hooks / "hooks.yml"
    restored = FileSnapshot(str(lower), 2, existed=True, content_hash="backup")
    conflict = HOOK_YAML.replace(b"id: format", b"id: acme/tools:hook/format")
    files = RollbackFiles([(restored.path, restored)], {"backup": conflict}, lambda _: None)
    planned = mh._rollback_hook_ids(hooks, files)
    lower.write_bytes(conflict)
    assert planned == mh._rollback_hook_ids(hooks, None)
    if hops == 33:
        # Path.resolve walks one link at a time, unlike the loader's exists() call.
        assert files.resolve(target) == (target.resolve(strict=True), None)


def test_rollback_deleted_interpreter_matches_restored_permissions(tmp_path: Path) -> None:
    from chrys.service.mutations.store import SnapshotPolicy, SnapshotStore
    from chrys.service.plugins.bindings import _pin_input

    store = SnapshotStore(tmp_path / "session", policy=SnapshotPolicy(skip_binary=False))
    path = tmp_path / "python.exe"
    path.write_bytes(b"MZ\x00binary")
    path.chmod(0o755)
    spec = InputSpec("py", "interpreter")
    expected = _pin_input(spec, str(path))
    backup = store.save(str(path), 2)
    path.unlink()
    files = RollbackFiles([(backup.path, backup)], {}, store.read_content)
    assert _pin_input(spec, str(path), files=files) == expected
    assert store.restore(backup).ok
    assert _pin_input(spec, str(path)) == expected


@pytest.mark.skipif(os.name != "posix", reason="POSIX executable bit")
@pytest.mark.parametrize("same_content", [True, False])
def test_rollback_previews_interpreter_mode_tightening(tmp_path: Path, same_content: bool) -> None:
    from chrys.service.mutations.store import SnapshotStore
    from chrys.service.plugins.bindings import _pin_input

    store = SnapshotStore(tmp_path / "session")
    path = tmp_path / "python"
    path.write_bytes(b"first")
    path.chmod(0o644)
    saved = store.save(str(path), 2)
    if not same_content:
        path.write_bytes(b"other")
    path.chmod(0o755)
    spec = InputSpec("py", "interpreter")
    files = RollbackFiles([(saved.path, saved)], {}, store.read_content)
    if same_content:
        expected = _pin_input(spec, str(path), files=files)
        assert store.restore(saved).outcome == RestoreOutcome.NOOP
        assert _pin_input(spec, str(path)) == expected
    else:
        with pytest.raises(ManifestError, match="not an executable"):
            _pin_input(spec, str(path), files=files)
        assert store.restore(saved).outcome == RestoreOutcome.APPLIED
        with pytest.raises(ManifestError, match="not an executable"):
            _pin_input(spec, str(path))


@pytest.mark.parametrize("change", ["delete", "dangling", "not_directory"])
def test_rollback_settings_recovery_follows_planned_link(tmp_path: Path, change: str) -> None:
    from chrys.foundation.config.yaml_store import read_yaml_document
    from chrys.service.mutations.store import SnapshotStore
    from tests.support.symlinks import symlink_or_skip

    path = tmp_path / "settings.yaml"
    data = tmp_path / "user.yaml"
    store = SnapshotStore(tmp_path / "session")
    if change == "delete":
        snap = store.save(str(path), 2)
        data.write_text("enabled: true", encoding="utf-8")
        symlink_or_skip(path, data)
    else:
        if change == "not_directory":
            if os.name == "nt":
                pytest.skip("POSIX trailing slash semantics")
            data.touch()
            os.symlink(str(data) + "/", path)
        else:
            symlink_or_skip(path, data)
        snap = store.save(str(path), 2)
        path.unlink()
        path.write_text("enabled: true", encoding="utf-8")
    assert read_yaml_document(path).doc == {"enabled": True}
    files = RollbackFiles([(snap.path, snap)], {}, store.read_content)
    assert files.is_symlink(path) == (change != "delete")
    projected = read_yaml_document(path, preview=files)
    assert store.restore(snap).ok
    assert projected.doc == read_yaml_document(path).doc
