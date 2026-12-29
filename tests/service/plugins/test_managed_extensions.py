# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise the bundle lifecycle through the same loaders used to build chat profiles."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import pytest

from chrys.extensions import Extension, ImageData, ToolContext, ToolOutput, TurnContext
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.platform import get_platform
from chrys.foundation.tool_call_context import get_tool_context
from chrys.service.extension_runtime import current_extension_scope
from chrys.service.plugins import bindings
from chrys.service.plugins.bindings import BindingEdit
from chrys.service.plugins.managed_extensions import check_loaded_extensions, prepare_extensions, prepared_extension
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_disable, plan_install
from chrys.service.plugins.resolver import resolve_effective_view, verify_managed_admission
from chrys.service.plugins.runtime import Selection, read_catalog
from chrys.service.profiles.agents.schema import ToolsConfig
from chrys.service.tools.packs import ToolBuild, assemble_extensions
from tests.service.plugins._extensions import attach_conflicting_tools

_MANIFEST = """\
plugin_api: 1
id: acme/check
version: 1.0.0
settings:
  strict: {type: boolean, default: true}
  internal: {type: string, default: private}
components:
  shortcut/check: {path: check.md, uses: [{ref: extension/checks, tools: [lint_check]}]}
  extension/checks:
    path: checks
    runtime: host
    settings: [strict]
    exports: {tools: [lint_check], observers: [on_user_input]}
"""
_MODULE = '''\
from chrys.extensions import Extension, ToolContext
from .helper import label

extension = Extension()

@extension.tool
async def lint_check(ctx:ToolContext) -> str:
    """Check this project."""
    return label if ctx.settings["strict"] else "off"

@extension.on_user_input
async def before(event):
    pass
'''


def _install(tmp_path: Path, *, module: str = _MODULE, manifest: str = _MANIFEST) -> Path:
    package = tmp_path / "package"
    (package / "checks").mkdir(parents=True)
    (package / "icode.plugin.yaml").write_text(manifest, encoding="utf-8")
    (package / "check.md").write_text("Use lint_check.", encoding="utf-8")
    (package / "checks/__init__.py").write_text(module, encoding="utf-8")
    (package / "checks/helper.py").write_text('label="checked"', encoding="utf-8")
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user")
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    edit = BindingEdit(consumer="Code", attach=("extensions=extension/checks",))
    attach = plan_configure(directory, "acme/check", scope="user", bindings=edit)
    apply_plan(directory, attach, confirm_digest=attach.plan_digest)
    return directory


def test_admission_detects_consumer_change_between_plugins(tmp_path: Path) -> None:
    directory = _install(tmp_path)
    other = tmp_path / "other"
    other.mkdir()
    attach_conflicting_tools(other, "second_check", consumer="QA")
    catalog = read_catalog(tmp_path)
    assert set(catalog.extensions) == {"chat:Code", "chat:QA"}
    admission = catalog.admission(Selection("QA", (), ()))

    def verify() -> bool:
        return verify_managed_admission(
            directory, str(tmp_path), skill_pins=None, shortcut_pin=None, admission=admission
        )

    assert verify()
    read = bindings.native_consumers

    def change_after_read():
        result = read()
        agents = directory / "agents"
        agents.mkdir(parents=True, exist_ok=True)
        (agents / "QA.yaml").write_text("name: QA\nid: replacement\n", encoding="utf-8")
        return result

    with patch.object(bindings, "native_consumers", change_after_read):
        assert not verify()
    updated = read_catalog(tmp_path)
    assert set(updated.extensions) == {"chat:Code"}
    assert "chat:QA" in updated.blocked


def test_attached_extensions_keep_order_across_configure(tmp_path: Path) -> None:
    package = tmp_path / "package"
    package.mkdir()
    names = ("alpha", "beta", "gamma")
    manifest = "plugin_api: 1\nid: acme/check\nversion: 1.0.0\ncomponents:\n"
    for name in names:
        manifest += f"  extension/{name}: {{path: {name}, runtime: host, exports: {{observers: [on_user_input]}}}}\n"
        (package / name).mkdir()
        (package / name / "__init__.py").write_text(
            "from chrys.extensions import Extension\nextension = Extension()\n"
            "@extension.on_user_input\nasync def observe(event): pass\n",
            encoding="utf-8",
        )
    (package / "icode.plugin.yaml").write_text(manifest, encoding="utf-8")
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user", inactive=True)
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)

    def attach(*components: str) -> None:
        edit = BindingEdit(consumer="Code", attach=tuple(f"extensions=extension/{name}" for name in components))
        change = plan_configure(directory, "acme/check", scope="user", bindings=edit)
        apply_plan(directory, change, confirm_digest=change.plan_digest)

    attach("beta", "alpha")
    attach("beta", "gamma")
    assert [item.component for item in read_catalog(tmp_path).extensions["chat:Code"]] == [
        "extension/beta",
        "extension/alpha",
        "extension/gamma",
    ]


def test_required_extension_with_tool_hooks_is_mandatory_even_on_an_optional_edge() -> None:
    from chrys.service.plugins.bindings import Choices, compile_bindings
    from chrys.service.plugins.manifest import parse_package_manifest

    manifest = parse_package_manifest(
        {
            "icode.plugin.yaml": b"""plugin_api: 1
id: acme/check
version: 1.0.0
components:
  agent/check: {path: check.yaml, requires: [extension/review]}
  extension/review: {path: review.py, runtime: host, exports: {after_tool_hooks: [review]}}
bindings:
  agent/check:
    extensions: [{ref: extension/review, optional: true}]
""",
            "check.yaml": b"name: Check\ninstructions: Check the result.\n",
            "review.py": b"pass",
        }
    )
    graph = compile_bindings(manifest, "local", ("agent/check",), {}, Choices(), Choices())
    (review,) = [node for node in graph["nodes"] if node["component"] == "extension/review"]
    assert not review["optional"]


async def test_managed_extension_and_shortcut(tmp_path: Path) -> None:
    directory = _install(tmp_path)
    catalog = read_catalog(tmp_path)
    entries = catalog.extensions["chat:Code"]
    (item,) = entries
    (shortcut,) = resolve_effective_view(directory, primary_cwd=str(tmp_path), kind="shortcut").shortcuts
    assert not verify_managed_admission(directory, str(tmp_path), skill_pins=None, shortcut_pin=shortcut.pin)
    await prepare_extensions(entries, str(tmp_path))
    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings(), vision=True)
    parts = await assemble_extensions(build, [], taken=[], managed=entries)
    assert verify_managed_admission(
        directory, str(tmp_path), skill_pins=None, shortcut_pin=shortcut.pin, extensions=parts.details
    )
    assert parts.details[item.id].observers == ["on_user_input"]
    assert get_tool_context(parts.tools[0]) == {"plugin_binding": item.binding}
    context = parts.runtimes[0].context
    assert context.settings == {"strict": True}
    assert context.binding_id == item.binding and context.data_format == "1"
    assert context.model_capabilities == {"vision"} and not context._uses_model
    assert context.data_dir.name == item.partition
    module = prepared_extension(item)
    assert isinstance(module, Extension)
    scope = parts.new_scope(list(parts.tools))
    await scope.activate(InvocationOrigin("turn", "s1", "turn-1", None))
    try:
        with current_extension_scope.set(scope):
            assert await parts.tools[0].invoke(arguments={}, skip_parsing=True) == "checked"
    finally:
        await scope.aclose()
    assert read_catalog(tmp_path).extensions == catalog.extensions
    with pytest.raises(ValueError, match="already in use"):
        await assemble_extensions(build, [], taken=["lint_check"], managed=entries)
    with pytest.raises(ValueError, match="Restart"):
        await prepare_extensions([replace(item, revision="another")], str(tmp_path))


async def test_bundle_observes_catalog_and_hook_withdrawal_through_existing_callbacks(tmp_path: Path) -> None:
    from chrys.foundation.models.invocations import current_invocation_origin
    from chrys.kernel import AgentSession, Message
    from chrys.kernel.context_delivery import ContextDelivery
    from chrys.service.agent_middleware.reminders.hook_notices import recorded_hook_notices
    from chrys.service.extension_context import DynamicContext
    from tests.support.reminder_calls import enrich_call
    from tests.support.reminder_stack import reminder_pair

    module = (
        _MODULE
        + """
from chrys.extensions import ContextUpdate, withdraw
seen = set()

@extension.on_history_change
async def changed(event):
    if event.reset:
        seen.clear()
    seen.difference_update(event.removed_hook_notices)

@extension.before_model
async def observe(request):
    view = request.visible_context
    seen.update(view.hook_notices)
    if not seen:
        return withdraw("pending")
    if view.has_catalog("skills"):
        return ContextUpdate("pending", "check pending")
"""
    )
    manifest = _MANIFEST.replace("[on_user_input]", "[on_user_input, before_model, on_history_change]")
    _install(tmp_path, module=module, manifest=manifest)
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    await prepare_extensions(entries, str(tmp_path))
    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    parts = await assemble_extensions(build, [], taken=[], managed=entries)
    scope = parts.new_scope(list(parts.tools))
    origin = InvocationOrigin("turn", "s", "turn", None)

    async def publish(event):
        pytest.fail("preparation cannot publish")

    session = AgentSession()
    delivery = session.context_delivery = ContextDelivery()
    plan = delivery.begin(session, False, None).prepare({}, len)
    mw, _ = reminder_pair(runtime=None, skill_catalog_provider=lambda: "private catalog")
    mw.prepare_turn()
    mw.queue_hook_reminders(["private hook"])
    opener = Message("user", ["first"])
    try:
        with current_invocation_origin.set(origin):
            await scope.activate(origin)
            source = DynamicContext(scope.events, origin, publish)
            initial = await source.collect(plan, await enrich_call(mw, [opener]))
            assert initial.result.targets[0].text == "check pending"
            await scope.withdraw(origin, notices=recorded_hook_notices([opener]))
            changed = await source.collect(initial, [Message("user", ["next"])])
            assert changed.result.targets[0].text is None
    finally:
        await scope.aclose()


async def test_binding_identity_survives_settings_changes_but_grant_does_not(tmp_path: Path) -> None:
    from chrys.service.extension_runtime import ExtensionScope
    from chrys.service.extensions import bind_extension

    directory = _install(tmp_path)
    (before,) = read_catalog(tmp_path).extensions["chat:Code"]
    plan = plan_configure(directory, "acme/check", scope="user", set_values={"strict": False})
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    (after,) = read_catalog(tmp_path).extensions["chat:Code"]
    assert after.binding == before.binding
    assert after.authorization != before.authorization
    assert after.settings == {"strict": False}

    extension = Extension()
    snapshots = []

    class Instance:
        def snapshot(self):
            return b"previous"

        async def aclose(self):
            pass

    @extension.runtime
    async def create(ctx: ToolContext):
        snapshots.append(ctx.snapshot)
        return Instance()

    @extension.on_user_input
    async def observe(event):
        pass

    origin = InvocationOrigin("turn", "s", "turn", None)
    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    state = {"messages": []}
    for item in (before, before, after):
        runtime = bind_extension(item.id, extension, build, managed=item).runtime
        assert runtime
        scope = ExtensionScope([runtime], lambda _: ())
        await scope.activate(origin, state)
        try:
            assert scope.events
            assert scope.events.history.accept("input") is (len(snapshots) != 2)
            scope.checkpoint(state)
        finally:
            await scope.aclose()
    assert snapshots == [None, b"previous", None]


@pytest.mark.parametrize("changed_grant", [False, True])
async def test_guided_retry_after_failed_admission_keeps_only_current_observer_inputs(
    tmp_path: Path, changed_grant: bool
):
    from chrys.extensions import RuntimeDeclaration
    from chrys.foundation.models.invocations import current_invocation_origin
    from chrys.foundation.trajectory.ids import new_analytics_id
    from chrys.foundation.trajectory.metadata import ANALYTICS_ITEM_ID_KEY
    from chrys.kernel import Message
    from chrys.service.extension_runtime import ExtensionScope
    from chrys.service.extension_state import HistoryEdit
    from chrys.service.extensions import bind_extension

    _install(tmp_path)
    (item,) = read_catalog(tmp_path).extensions["chat:Code"]
    extension = Extension()
    seen = []

    @extension.on_user_input
    async def observe(event):
        seen.append(event.text)

    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    runtime = bind_extension(item.id, extension, build, managed=item).runtime
    assert runtime

    async def unavailable(ctx):
        raise RuntimeError("optional observer unavailable")

    optional = replace(runtime, extension_id="optional", required=False, declaration=RuntimeDeclaration(unavailable, 1))
    state = {"messages": []}
    for text in ("original", "note"):
        if changed_grant and text == "note":
            runtime = replace(runtime, authorization="new-grant")
        scope = ExtensionScope([runtime, optional], lambda _: ())
        key = new_analytics_id()
        edit = HistoryEdit(state, opening_id=key, scope=scope)
        state["messages"].append(Message("user", [text], additional_properties={ANALYTICS_ITEM_ID_KEY: key}))
        edit.commit(state)
        await scope.aclose()

    scope = ExtensionScope([runtime, optional], lambda _: ())
    origin = InvocationOrigin("turn", "s", "turn", None)
    try:
        with current_invocation_origin.set(origin):
            await scope.activate(origin, state)
            assert scope.events
            await scope.events.begin([Message("user", ["retry"])], history=state["messages"])
        assert seen == (["note", "retry"] if changed_grant else ["original", "note", "retry"])
    finally:
        await scope.aclose()


async def test_failed_history_invalidation_withholds_context_and_snapshot_until_reset(tmp_path: Path) -> None:
    from chrys.extensions import ContextUpdate
    from chrys.foundation.models.invocations import current_invocation_origin
    from chrys.kernel import AgentSession, Message
    from chrys.kernel.context_delivery import ContextDelivery
    from chrys.kernel.context_plan import Ledger, Target
    from chrys.service.extension_context import DynamicContext
    from chrys.service.extension_runtime import ExtensionScope
    from chrys.service.extension_state import restore, snapshot_for
    from chrys.service.extensions import bind_extension

    _install(tmp_path)
    (item,) = read_catalog(tmp_path).extensions["chat:Code"]
    extension = Extension()
    changes = []
    requests = []
    failing = True

    class Instance:
        def snapshot(self):
            return b"state"

        async def aclose(self):
            pass

    @extension.runtime
    async def create(ctx):
        return Instance()

    @extension.on_history_change
    async def change(event):
        changes.append(event.reset)
        if failing:
            raise RuntimeError("could not invalidate")

    @extension.before_model
    async def produce(request):
        requests.append(request)
        return ContextUpdate("key", "fresh")

    healthy = Extension()
    healthy_requests = []

    @healthy.before_model
    async def keep(request):
        healthy_requests.append(request)
        return ContextUpdate("key", "stable")

    async def publish(event):
        pytest.fail("collect does not publish")

    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    runtime = bind_extension(item.id, extension, build, managed=item).runtime
    peer = bind_extension("native", healthy, build).runtime
    assert runtime and peer
    scope = ExtensionScope([runtime, peer], lambda _: ())
    origin = InvocationOrigin("turn", "s", "turn", None)
    session = AgentSession()
    delivery = session.context_delivery = ContextDelivery()
    state = session.state.setdefault("chrys_history", {})
    old = Target(f"main@{item.authorization}", item.id, "key", 1, "obsolete")
    other = Target("main", "native", "key", 1, "keep")
    Ledger((old, other)).save(state)
    try:
        with current_invocation_origin.set(origin):
            await scope.activate(origin)
            assert scope.events
            source = DynamicContext(scope.events, origin, publish)
            plan = delivery.begin(session, False, None).prepare({}, len)
            messages = [Message("user", ["first"])]
            assert (await source.collect(plan, messages)).result.targets[0].text == "fresh"
            await scope.events.change("withdraw", ("removed",))
            assert (await source.collect(plan, messages)).result.targets[0].text is None
            assert changes == [False, True]
            scope.checkpoint(state)
            assert snapshot_for(restore(state), runtime.state_key) is None
            assert Ledger.load(state).targets == (replace(old, version=2, text=None), other)
            messages.append(Message("user", ["next"]))
            assert (await source.collect(plan, messages)).result.targets[0].text is None
            assert len(requests) == 1

            failing = False
            scope.events._budget = 0  # The previous tool batch used the observation budget.
            # Same input as the failed collection. Only the recovered producer needs to run.
            recovered = await source.collect(plan, messages)
            assert changes[-1] and requests[-1].states[0].text is None
            assert recovered.result.targets[0].text == "fresh"
            assert (await source.collect(plan, messages)).result == recovered.result
            assert len(requests) == len(healthy_requests) == 2
            assert recovered.result.targets[1].text == "stable"
            scope.checkpoint(state)
            assert snapshot_for(restore(state), runtime.state_key) == b"state"
    finally:
        await scope.aclose()


async def test_missing_runtime_snapshot_withdraws_only_its_own_context(tmp_path: Path) -> None:
    from chrys.kernel.context_plan import Ledger, Target
    from chrys.service.extension_runtime import ExtensionScope
    from chrys.service.extensions import bind_extension

    _install(tmp_path)
    (item,) = read_catalog(tmp_path).extensions["chat:Code"]
    extension = Extension()

    class Instance:
        def snapshot(self):
            return b"saved"

        async def aclose(self):
            pass

    @extension.runtime
    async def create(ctx: ToolContext):
        return Instance()

    @extension.before_model
    async def produce(request):
        return None

    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    runtime = bind_extension(item.id, extension, build, managed=item).runtime
    assert runtime
    target = Target(f"main@{item.authorization}", item.id, "key", 1, "pending", "label")
    other = Target("main", "native", "key", 1, "keep")
    state = {}
    Ledger((target, other)).save(state)
    scope = ExtensionScope([runtime], lambda _: ())
    await scope.activate(InvocationOrigin("turn", "s", "turn", None), state)
    try:
        assert Ledger.load(state).targets == (replace(target, version=2, text=None, display=None), other)
    finally:
        await scope.aclose()


async def test_revocation_before_first_import(tmp_path: Path) -> None:
    directory = _install(tmp_path)
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    plan = plan_disable(directory, "acme/check", scope="user")
    apply_plan(directory, plan, confirm_digest=plan.plan_digest)
    with pytest.raises(ValueError, match="authorization changed"):
        await prepare_extensions(entries, str(tmp_path))


async def test_declared_exports_checked_before_callbacks(tmp_path: Path) -> None:
    _install(tmp_path, module=_MODULE.replace("lint_check", "other_tool"))
    entries = read_catalog(tmp_path).extensions["chat:Code"]
    await prepare_extensions(entries, str(tmp_path))
    problem = prepared_extension(entries[0])
    assert isinstance(problem, str) and "exports.tools" in problem
    with pytest.raises(ValueError, match=r"exports\.tools"):
        check_loaded_extensions(entries)
    check_loaded_extensions([replace(entries[0], optional=True)])


@pytest.mark.parametrize("cls", [ToolContext, TurnContext])
def test_read_only_settings(tmp_path: Path, cls: type[ToolContext]) -> None:
    settings = {"data": [{"active": True}]}
    ctx = cls.for_testing(tmp_path, settings=settings, binding_id="example")
    settings["data"][0]["active"] = False
    assert ctx.settings["data"] == ({"active": True},)
    with pytest.raises(TypeError):
        ctx.settings["data"][0]["active"] = False


@pytest.mark.parametrize("cancel_spill", [False, True])
async def test_bound_tool_returns_validated_image(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cancel_spill: bool
) -> None:
    from base64 import b64encode
    from io import BytesIO

    from PIL import Image

    from chrys.kernel.tools import SyncToolCancelledAfterCompletion
    from chrys.service.extensions import bind_extension

    data = BytesIO()
    Image.new("RGB", (4, 3)).save(data, format="PNG")
    extension = Extension()

    @extension.tool
    async def capture() -> ToolOutput:
        """Capture one image."""
        return ToolOutput("long output" if cancel_spill else "", (ImageData(data.getvalue(), "image/png"),))

    build = ToolBuild(ToolsConfig(), "Code", SessionEnvironment(str(tmp_path), get_platform()), Settings())
    if cancel_spill:

        async def cancelled(*_args):
            raise SyncToolCancelledAfterCompletion("saved output")

        monkeypatch.setattr("chrys.service.tools.spill.bound_result_text_deferred", cancelled)
    (tool,) = bind_extension("capture", extension, build).tools
    if cancel_spill:
        with pytest.raises(SyncToolCancelledAfterCompletion) as caught:
            await tool.invoke(arguments={}, skip_parsing=True)
        text, image = caught.value.completed_result
        assert text.text == "saved output"
    else:
        (image,) = await tool.invoke(arguments={}, skip_parsing=True)
    assert image.media_type == "image/png"
    assert image.uri == f"data:image/png;base64,{b64encode(data.getvalue()).decode()}"
    assert image.additional_properties["width"] == 4


@pytest.fixture
def extension_host(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from chrys.foundation.models.session_surface import SessionSurface
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile

    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "test")

    def make_host(session_id: str | None = None) -> ChrysSessionHost:
        models = ModelProfileRegistry()
        models.register(ModelProfile(id="test", name="Test", provider="mock", model_id="mock-model"))
        return ChrysSessionHost(
            profile_name="" if session_id else "Code",
            session_id=session_id,
            model_registry=models,
            settings=Settings(model_profile="test"),
            cwd=str(tmp_path),
            surface=SessionSurface.TUI,
        )

    return make_host


@pytest.mark.parametrize("operation", ["reload", "restore", "restore-build"])
async def test_unreadable_state_cannot_drop_bound_extension(tmp_path: Path, extension_host, operation: str) -> None:
    import asyncio

    from chrys.foundation.events.types import AgentLoadStarted, SettingsReload
    from chrys.orchestration.session_host import HeadlessRunError
    from chrys.service.plugins.state import state_file_path

    directory = await asyncio.to_thread(_install, tmp_path)
    host = extension_host()
    try:
        await host.start()
        original = host.engine.current.require_loaded()
        assert original.plugin_admission.digest
        if operation != "reload":
            await host.run_until_final("hello", timeout=5)
            session_id = host.session_id
            await host.shutdown()
            host = extension_host(session_id)
        path = state_file_path(directory)
        raw = path.read_bytes()
        if operation == "restore-build":

            async def corrupt_on_load(event: AgentLoadStarted) -> None:
                if event.operation == "restore":
                    path.write_text("broken", encoding="utf-8")

            await host.event_bus.subscribe(AgentLoadStarted, corrupt_on_load)
        else:
            path.write_text("broken", encoding="utf-8")
        if operation != "reload":
            with pytest.raises(HeadlessRunError, match=r"state\.json"):
                await host.start()
            return

        reload = SettingsReload(manual=True, session_id=host.session_id)
        await host.event_bus.publish(reload)
        assert host.engine.current.loaded is original
        path.write_bytes(raw)
        disable = plan_disable(directory, "acme/check", scope="user")
        apply_plan(directory, disable, confirm_digest=disable.plan_digest)
        await host.event_bus.publish(reload, raise_handler_errors=True)
        assert not host.engine.current.require_loaded().plugin_admission.digest
    finally:
        await host.shutdown()


@pytest.mark.parametrize("action", ["native", "existing", "new", "clear", "restore", "reset", "rollback"])
async def test_new_session_rechecks_required_plugin_state_during_build(
    tmp_path: Path, extension_host, action: str
) -> None:
    import asyncio

    from chrys.foundation.events.types import AgentLoadStarted, SessionClear, SessionNew, SessionRestore, UserRollback
    from chrys.service.plugins.state import state_file_path

    directory = get_platform().config_dir
    if action == "existing":
        await asyncio.to_thread(_install, tmp_path)
    host = extension_host()
    try:
        await host.start()
        assert host.engine.current.has_plugin_bindings() is (action == "existing")
        if action in ("restore", "reset", "rollback"):
            await host.run_until_final("one", timeout=5)
            await host.run_until_final("two", timeout=5)
        path = state_file_path(directory)
        path.parent.mkdir(parents=True, exist_ok=True)
        if action == "native":
            path.write_text("broken", encoding="utf-8")
        else:
            if action != "existing":
                await asyncio.to_thread(_install, tmp_path)

            # Corrupt the registry after preflight and before the target build's discovery.
            async def corrupt_on_load(event: AgentLoadStarted) -> None:
                path.write_text("broken", encoding="utf-8")

            await host.event_bus.subscribe(AgentLoadStarted, corrupt_on_load)
        if action == "clear":
            event = SessionClear(session_id=host.session_id)
        elif action == "restore":
            event = SessionRestore(session_id=host.session_id)
        elif action in ("reset", "rollback"):
            event = UserRollback(
                target_turn=0 if action == "reset" else 1, session_id=host.session_id, revert_changes=False
            )
        else:
            event = SessionNew()
        await host.event_bus.publish(event, raise_handler_errors=True)
        assert event.result.committed
        if action == "native":
            assert event.result.error is None
            assert host.engine.current.loaded is not None
        else:
            assert path.read_text(encoding="utf-8") == "broken"
            assert event.result.error and "state.json" in event.result.error.message
            assert host.engine.current.loaded is None
    finally:
        await host.shutdown()


@pytest.mark.parametrize(
    ("target", "conflict"),
    [
        (0, None),
        (1, None),
        (0, "read_file"),
        (1, "check"),
        (1, "explore_agent"),
        ("clear", None),
        ("new", None),
        ("clear", "missing"),
        ("new", "missing"),
        ("clear", "check"),
        ("clear", "revision"),
    ],
)
async def test_session_transition_checks_plugin_state_before_discarding_history(
    tmp_path: Path, extension_host, target: int | str, conflict: str | None
) -> None:
    import asyncio
    from unittest.mock import patch

    from chrys.foundation.events.types import SessionClear, SessionNew, UserRollback
    from chrys.service.plugins.state import state_file_path

    if conflict in (None, "revision", "missing"):
        await asyncio.to_thread(_install, tmp_path)
    host = extension_host()
    try:
        await host.start()
        await host.run_until_final("one", timeout=5)
        await host.run_until_final("two", timeout=5)
        session = host.engine.session.session_dir / "session.json"
        original = session.read_bytes()
        runtime = host.engine.current.loaded
        if conflict is None:
            state_file_path(get_platform().config_dir).write_text("broken", encoding="utf-8")
        elif conflict == "missing":
            state_file_path(get_platform().config_dir).parent.rename(tmp_path / "moved-plugins")
        elif conflict == "revision":
            from chrys.service.plugins.plan import plan_update

            directory = get_platform().config_dir
            (tmp_path / "package/checks/helper.py").write_text('label="updated"', encoding="utf-8")
            update, source = plan_update(directory, "acme/check", scope="user")
            apply_plan(directory, update, fetched_source=source, confirm_digest=update.plan_digest)
        else:
            await asyncio.to_thread(attach_conflicting_tools, tmp_path, conflict)
        if target == "clear":
            event = SessionClear(session_id=host.session_id)
        elif target == "new":
            event = SessionNew()
        else:
            event = UserRollback(target_turn=target, session_id=host.session_id, revert_changes=False)
        with patch("chrys.service.plugins.managed_extensions.prepare_extensions") as prepare:
            await host.event_bus.publish(event, raise_handler_errors=True)
            assert not event.result.committed
            prepare.assert_not_awaited()
        assert event.result.error and (conflict or "state.json") in event.result.error.message
        assert host.engine.current.loaded is runtime
        assert session.read_bytes() == original
        assert host.engine.session.turn_number == 2
    finally:
        await host.shutdown()


@pytest.mark.parametrize(("name", "target"), [("web_search", "Code"), ("web_fetch", "Explore")])
def test_rollback_only_reserves_active_web_tools(tmp_path: Path, name: str, target: str) -> None:
    import json

    from chrys.service.plugins.runtime import check_session_profiles
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.models.registry import ModelProfileRegistry
    from chrys.service.profiles.models.schema import ModelProfile

    attach_conflicting_tools(tmp_path, name, "Code" if target == "Code" else "chat:Code/sub_agents:Explore")
    agents = AgentProfileRegistry()
    agents.load_builtins()
    code = agents.get("Code")
    agent = agents.get(target)
    assert code is not None and agent is not None
    agent.tools.builtins = [name]
    with pytest.raises(ValueError, match=name):
        check_session_profiles(str(tmp_path), code, agents, None, Settings())

    disabled = Settings(web_search_mode="off", web_fetch_mode="off")
    check_session_profiles(str(tmp_path), code, agents, None, disabled)
    agent.tools.builtins = []
    check_session_profiles(str(tmp_path), code, agents, None, Settings())

    models = ModelProfileRegistry()
    options = json.dumps({"tools": [{"type": name}]})
    models.register(ModelProfile(id="host", name="Hosted", provider="mock", model_id="mock", chat_options=options))
    agent.model.profile_id = "host"
    with pytest.raises(ValueError, match=name):
        check_session_profiles(str(tmp_path), code, agents, models, disabled)


def test_rollback_only_reserves_registered_acp_tool_names(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.service.plugins.runtime import check_session_profiles
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AcpAgentConfig, AgentProfile, SubAgentRef

    attach_conflicting_tools(tmp_path, "external")
    agents = AgentProfileRegistry()
    agents.load_builtins()
    code = agents.get("Code")
    assert code is not None
    code.sub_agents.agents = [SubAgentRef(profile="External", tool_name="external")]
    acp = AcpAgentConfig(command="agent")
    agents.register(AgentProfile(name="External", acp=acp))
    monkeypatch.setenv("CHRYS_ACP_SUBAGENT_DEPTH", "0")
    with pytest.raises(ValueError, match="external"):
        check_session_profiles(str(tmp_path), code, agents, None, Settings())
    monkeypatch.setenv("CHRYS_ACP_SUBAGENT_DEPTH", "3")
    check_session_profiles(str(tmp_path), code, agents, None, Settings())
    monkeypatch.setenv("CHRYS_ACP_SUBAGENT_DEPTH", "0")
    acp.command = ""
    check_session_profiles(str(tmp_path), code, agents, None, Settings())
