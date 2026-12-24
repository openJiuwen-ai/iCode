# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session extension factories, confirmed participants and ownership across main-chat rebuilds."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path

import pytest

from chrys.extensions import Extension, SessionRuntimeContext, ToolContext
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.platform import get_platform
from chrys.service.extension_runtime import BoundRuntime, ExtensionActivationError, ExtensionScope
from chrys.service.llm.mock import MockResponse
from chrys.service.plugins.managed_extensions import prepare_extensions, prepared_extension
from chrys.service.plugins.manifest import component_support_problem, parse_package_manifest
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_install
from chrys.service.plugins.resolver import resolve_effective_view
from chrys.service.plugins.runtime import Selection, catalog_from_view, read_catalog
from tests.support.pipeline_helpers import create_test_engine

_MANIFEST = """\
plugin_api: 1
id: acme/agents
version: 1.0.0
settings:
  language: {type: string, default: en}
components:
  agent/first: {path: first.yaml}
  agent/second: {path: second.yaml}
  extension/browser:
    path: browser.py
    runtime: host
    settings: [language]
    exports: {runtime: session, contexts: [visit]}
bindings:
  agent/first:
    extensions: [{ref: extension/browser}]
  agent/second:
    extensions: [{ref: extension/browser}]
"""
_MODULE = """\
from chrys.extensions import Extension, SessionRuntimeContext
extension = Extension()

class Browser:
    def __init__(self, config):
        self.config = config
        self.visits = []
        self.closed = 0

    async def aclose(self):
        self.closed += 1

@extension.runtime(scope="session")
async def open_browser(config: SessionRuntimeContext):
    return Browser(config)

@extension.context
async def visit(ctx):
    ctx.runtime.visits.append((ctx.agent_name, ctx.binding_id))
    return ctx.runtime.config.settings["language"]
"""
_FIRST = "acme/agents:agent/first"
_SECOND = "acme/agents:agent/second"


def _files(module: str = _MODULE) -> dict[str, bytes]:
    return {
        "icode.plugin.yaml": _MANIFEST.encode(),
        "first.yaml": b"name: First\ninstructions: First.\n",
        "second.yaml": b"name: Second\ninstructions: Second.\n",
        "browser.py": module.encode(),
    }


def _install(tmp_path: Path, module: str = _MODULE) -> Path:
    package = tmp_path / "package"
    package.mkdir()
    for name, data in _files(module).items():
        (package / name).write_bytes(data)
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    return directory


def test_session_support_is_inferred_and_checked_before_import(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.service.plugins import manifest

    _install(tmp_path)
    assert read_catalog(tmp_path).extensions
    files = _files()
    spec = parse_package_manifest(files)
    component = spec.components["extension/browser"]
    assert component.requires_features == ("session_runtime",)
    assert component_support_problem(spec, component) is None
    monkeypatch.setattr(manifest, "SUPPORTED_HOST_FEATURES", manifest.SUPPORTED_HOST_FEATURES - {"session_runtime"})
    assert not read_catalog(tmp_path).extensions
    unsupported = parse_package_manifest(files)
    assert "session_runtime" in component_support_problem(unsupported, unsupported.components["extension/browser"])


def test_session_observers_are_rejected_before_import() -> None:
    files = _files()
    files["icode.plugin.yaml"] = files["icode.plugin.yaml"].replace(
        b"contexts:", b"observers: [on_user_input], contexts:"
    )
    spec = parse_package_manifest(files)
    assert "observers" in component_support_problem(spec, spec.components["extension/browser"])


async def test_session_manifest_rejects_build_factory(tmp_path: Path) -> None:
    _install(tmp_path, _MODULE.replace('scope="session"', 'scope="build"'))
    entries = read_catalog(tmp_path).extensions[f"chat:{_FIRST}"]
    await prepare_extensions(entries, str(tmp_path))
    reason = prepared_extension(entries[0])
    assert isinstance(reason, str) and "Declared runtime" in reason


def test_every_participants_grant_is_pinned_by_each_chat(tmp_path: Path) -> None:
    directory = _install(tmp_path)
    view = resolve_effective_view(directory, primary_cwd=str(tmp_path))
    original = catalog_from_view(view)
    (plugin,) = view.plugins
    second = original.extensions[f"chat:{_SECOND}"][0]
    first = original.extensions[f"chat:{_FIRST}"][0]
    assert first.session_key and first.session_key == second.session_key
    assert first.authorization != second.authorization
    grants = tuple(
        replace(grant, grant_id="renewed")
        if node["consumer"] == f"chat:{_SECOND}" and node["component"] == first.component
        else grant
        for node, grant in zip(plugin.bindings["nodes"], plugin.binding_grants, strict=True)
    )
    changed = catalog_from_view(replace(view, plugins=(replace(plugin, binding_grants=grants),)))
    current = changed.extensions[f"chat:{_FIRST}"][0]
    assert current.authorization == first.authorization
    assert current.session_key != first.session_key
    selection = Selection(_FIRST, (), ())
    assert original.admission(selection) != changed.admission(selection)
    assert not catalog_from_view(view, workflow=True).extensions[f"chat:{_FIRST}"][0].session_key


async def test_chat_keeps_resource_but_switches_context_and_retires_after_reauthorization(tmp_path: Path) -> None:
    directory = _install(tmp_path)
    catalog = read_catalog(tmp_path)
    ctx = await create_test_engine([MockResponse(text="ok") for _ in range(3)], tmp_path, surface=SessionSurface.CLI)

    def browser():
        scope = ctx.engine.current.require_loaded().conversation.extension_scope
        assert scope is not None and scope.active
        (instance,) = scope.instances.values()
        return instance

    try:
        await ctx.engine.loader.reload(catalog.agents[_FIRST])
        await ctx.send_message("first")
        resource = browser()
        assert type(resource.config) is SessionRuntimeContext
        assert resource.config.settings == {"language": "en"}
        with pytest.raises(TypeError):
            resource.config.settings["language"] = "fr"
        await ctx.engine.loader.reload(catalog.agents[_SECOND])
        await ctx.engine.loader.reload(catalog.agents[_FIRST])
        await ctx.engine.loader.reload(catalog.agents[_SECOND])
        await ctx.send_message("second")
        assert browser() is resource
        assert resource.closed == 0
        assert resource.visits == [(name, catalog.extensions[f"chat:{name}"][0].binding) for name in (_FIRST, _SECOND)]
        plan = plan_configure(directory, "acme/agents", scope="user", set_values={"language": "fr"})
        apply_plan(directory, plan, confirm_digest=plan.plan_digest)
        await ctx.engine.loader.reload(catalog.agents[_FIRST])
        assert resource.closed == 1
        await ctx.send_message("third")
        fresh = browser()
        assert fresh is not resource and fresh.config.settings == {"language": "fr"}
        await ctx.engine.loader.reload(catalog.agents[_SECOND])
    finally:
        await ctx.cleanup()
    assert resource.closed == fresh.closed == 1


async def test_snapshot_is_rejected_and_closed_with_config_only(tmp_path: Path) -> None:
    extension = Extension()
    closed = []

    class Invalid:
        def snapshot(self):
            raise AssertionError("must never capture a session snapshot")

        async def aclose(self):
            closed.append(self)

    @extension.runtime(scope="session")
    async def create(config: SessionRuntimeContext):
        assert config.resource_path("schema") == tmp_path
        assert config.data_dir == tmp_path
        return Invalid()

    context = ToolContext.for_testing(tmp_path, data_dir=tmp_path, resources={"schema": tmp_path})
    runtime = BoundRuntime("browser", extension.runtime_factory, (), context, True, (), session_key="pinned")
    scope = ExtensionScope([runtime], lambda failed: ())
    try:
        with pytest.raises(ExtensionActivationError, match="snapshot"):
            await scope.activate(InvocationOrigin("turn", "s", "t", None))
    finally:
        await asyncio.gather(scope.aclose(), scope.aclose())
    assert len(closed) == 1


async def test_cancelled_close_drains_once_and_blocks_next_binding_on_failure(tmp_path: Path) -> None:
    from tests.support.waiting import wait_for

    extension = Extension()
    entered, release = asyncio.Event(), asyncio.Event()
    closed = []

    class Browser:
        async def aclose(self):
            entered.set()
            await release.wait()
            closed.append(self)
            raise RuntimeError("browser is still running")

    @extension.runtime(scope="session")
    async def create(config: SessionRuntimeContext):
        return Browser()

    context = ToolContext.for_testing(tmp_path, session_id="s")
    bound = BoundRuntime("a", extension.runtime_factory, (), context, True, (), session_key="g", resource_id="browser")
    first = ExtensionScope([bound], lambda failed: ())
    second = ExtensionScope([replace(bound, extension_id="b", session_key="new")], lambda failed: ())
    second.handoff.previous = first.handoff
    origin = InvocationOrigin("turn", "s", "t", None)
    await first.activate(origin)
    instance = first.instances[bound]
    second.inherit_session_resources(first)
    closer = asyncio.create_task(first.aclose())
    try:
        await wait_for(lambda: entered.is_set() or closer.done())
        if closer.done():
            await closer
        assert entered.is_set()
        closer.cancel()
        concurrent = asyncio.create_task(first.aclose())
        activation = asyncio.create_task(second.activate(origin))
        try:
            await asyncio.sleep(0)
            assert not activation.done() and not first.handoff.released.is_set()
        finally:
            release.set()
            await asyncio.gather(concurrent, activation, return_exceptions=True)
        with pytest.raises(asyncio.CancelledError):
            await closer
        with pytest.raises(ExtensionActivationError, match="did not close cleanly"):
            await activation
        assert closed == [instance]
    finally:
        release.set()
        await asyncio.gather(closer, first.aclose(), second.aclose(), return_exceptions=True)


async def test_cancellation_during_activation_rollback_still_drains_session(tmp_path: Path) -> None:
    from tests.support.waiting import wait_for

    good = Extension()
    broken = Extension()
    entered, release = asyncio.Event(), asyncio.Event()
    closed = []

    class Browser:
        async def aclose(self):
            entered.set()
            await release.wait()
            closed.append(self)

    @good.runtime(scope="session")
    async def open_browser(config: SessionRuntimeContext):
        return Browser()

    @broken.runtime
    async def fail(ctx: ToolContext):
        raise ValueError("cannot activate")

    context = ToolContext.for_testing(tmp_path, session_id="s")
    browser = BoundRuntime("browser", good.runtime_factory, (), context, True, (), session_key="browser")
    other = BoundRuntime("other", broken.runtime_factory, (), context, True, ())
    scope = ExtensionScope([browser, other], lambda failed: ())
    task = asyncio.create_task(scope.activate(InvocationOrigin("turn", "s", "t", None)))
    try:
        await wait_for(lambda: entered.is_set() or task.done())
        if task.done():
            await task
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await scope.aclose()
    assert task.cancelled() and len(closed) == 1


def test_named_instances_have_separate_close_failures(tmp_path: Path) -> None:
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.service.extensions import bind_extension
    from chrys.service.profiles.agents.schema import ToolsConfig
    from chrys.service.tools.packs import ToolBuild

    _install(tmp_path)
    item = read_catalog(tmp_path).extensions[f"chat:{_FIRST}"][0]
    build = ToolBuild(ToolsConfig(), "First", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    extension = Extension()

    @extension.runtime(scope="session")
    async def create(config: SessionRuntimeContext):
        raise AssertionError("binding must not activate the factory")

    def key(alias: str, binding: str) -> str:
        named = replace(item, instance_id=alias, binding=binding)
        runtime = bind_extension(named.id, extension, build, managed=named).runtime
        assert runtime is not None
        return runtime.close_key

    assert key("red", "first") == key("red", "second")
    assert key("red", "first") != key("blue", "first")
