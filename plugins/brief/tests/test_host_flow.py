# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The plugin driven through iCode's extension interface: input, tool results, the Brief and the review."""

# ruff: noqa: S101 - pytest assertions in the standalone plugin test directory.

from __future__ import annotations

import dataclasses
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import plugins.brief as loaded_entry
import pytest
from brief_testing import claim, delta, verdict, with_every_requirement
from plugins.brief import ProfileModel, status
from plugins.brief.scripts.brief.adapters import model as model_module
from plugins.brief.scripts.brief.adapters import routing
from plugins.brief.scripts.brief.adapters.context import _template_prefix, lookup_refs, status_requested, task_input
from plugins.brief.scripts.brief.adapters.session import config as config_module
from plugins.brief.scripts.brief.adapters.session.tool_session import ToolBrief
from plugins.brief.scripts.brief.adapters.ui.commands import brief_history, status_snapshot
from plugins.brief.scripts.brief.implementation.briefing.render import STATUS_ON_REVIEW_NOTE
from plugins.brief.scripts.brief.implementation.gate.controller import STATE

from chrys.extensions import ContextState, ToolResult
from chrys.foundation import platform as platform_module
from chrys.foundation.config.settings import Settings
from chrys.foundation.models.invocations import InvocationOrigin, current_invocation_origin
from chrys.foundation.models.session_env import SessionEnvironment
from chrys.foundation.models.workspace import WorkingDir, Workspace
from chrys.foundation.tool_result_metadata import (
    SHELL_EXIT_CODE_METADATA_KEY,
    TOOL_RESULT_METADATA_KEY,
    merge_tool_result_facts,
    tool_output_flags,
)
from chrys.kernel import ChatResponse, Content, Message
from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
from chrys.service.extension_events import new_analytics_id
from chrys.service.extension_model import ExtensionModels
from chrys.service.extension_runtime import ExtensionScope, current_extension_scope
from chrys.service.extensions import bind_extension
from chrys.service.llm.clients import create_client
from chrys.service.plugins.managed_extensions import ManagedExtension
from chrys.service.profiles.agents.schema import ToolsConfig
from chrys.service.profiles.models.loader import load_profile_from_yaml
from chrys.service.profiles.models.options import effective_chat_options
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.tools.packs import ToolBuild
from chrys.service.tools.spill import bound_process_output

try:
    from chrys.extensions import ContextView
except ImportError:  # The 0.41.0 release predates the visible_context parameter.
    ContextView = None

_PLUGIN = Path(__file__).resolve().parents[1]
_SESSION = "s-1"
_REQUEST = "Fix total() in total.py so that it returns the sum of its arguments."
_REQUIREMENT = "total() returns the sum of its arguments."
_PROFILE = "id: brief-test\nname: brief-test\nprovider: openai\nmodel_id: m1\nbase_url: https://api.openai.com/v1\n"
_EXTRACTION = {
    "goal": "Make total() return the sum of its arguments.",
    "requirements": [{"id": "R1", "text": _REQUIREMENT, "reference_derived": False}],
    "constraints": [],
    "signature_changes": [],
}


class Endpoint:
    """Stands in for the maintenance profile's endpoint: answers each request by the schema it names."""

    def __init__(self, deltas=()):
        self.calls = []
        self.models = []
        self.profiles = []
        self.deltas = list(deltas)
        self.requirements = {"R1"}

    async def create_client(self, profile):
        self.profiles.append(profile.id)
        return SimpleNamespace(aclose=self._closed)

    async def _closed(self):
        return None

    async def get_final_response(self, client, messages, *, stream, options):
        prompt = "\n".join(message.text or "" for message in messages)
        title = re.search(r'"title":\s*"([A-Za-z]+)"', prompt).group(1)
        self.calls.append(title)
        self.models.append(options.get("model"))
        if title == "IssueRequirementExtraction":
            answer = _EXTRACTION
        elif title == "ClaimMaintenanceDelta":
            answer = with_every_requirement(self.deltas.pop(0) if self.deltas else delta(), self.requirements)
        elif title == "BriefRecordSearch":
            answer = {"matches": []}
        elif title == "RequirementCheck":
            answer = {"checks": []}
        else:
            assert title == "BriefRequirementAssessment"
            answer = {"assessments": [verdict("R1", "met", ["C-001"])]}
        return SimpleNamespace(text=json.dumps(answer), finish_reason="stop", usage_details=None)


@pytest.fixture
def home(tmp_path, monkeypatch):
    """An iCode home of this test's own: the config directory no longer is the developer's."""
    root = tmp_path.resolve()
    # brief.json is read from the conventional directory, which follows the environment, not the platform.
    monkeypatch.setattr(config_module, "conventional_config_dir", lambda: root / "config")
    detect = platform_module.detect_platform
    pinned = dataclasses.replace(platform_module.get_platform(), config_dir=root / "config", data_dir=root / "config")
    platform_module.detect_platform = lambda: pinned
    platform_module.get_platform.cache_clear()
    try:
        yield root
    finally:
        platform_module.detect_platform = detect
        platform_module.get_platform.cache_clear()


class Host:
    """One main session of iCode with the plugin bound, as the agent build and the turn loop drive it."""

    def __init__(self, home, extension, *, kind="turn", managed=None):
        self.home = home
        work = home / "work"
        work.mkdir(exist_ok=True)
        folders = Workspace(primary_cwd=str(work), working_dirs=[WorkingDir(path=str(work), is_primary=True)])
        build = ToolBuild(
            tools=ToolsConfig(builtins=[]),
            agent_name="Code",
            runtime=SessionEnvironment.capture(session_id=_SESSION, workspace=folders),
            settings=Settings(),
            session_id=_SESSION,
            session_dir=home / "session",
        )
        self.bound = bind_extension(managed.id if managed else "brief", extension, build, managed=managed)
        self.scope = ExtensionScope([self.bound.runtime], lambda failed: ())
        self.origin = InvocationOrigin(kind, _SESSION, "invocation-1", None)
        self.tools = {tool.name: tool for tool in self.bound.tools}
        self._calls = 0

    def select_maintenance_profile(self):
        """What a user does to give Brief its own model: a profile file and its ID in the plugin's data folder."""
        models = platform_module.get_platform().config_dir / "models"
        models.mkdir(parents=True)
        (models / "brief-test.yaml").write_text(_PROFILE + "api_key: unused\n", encoding="utf-8")
        data = self.bound.runtime.context.data_dir
        # Nothing below may touch a folder outside this test's home.
        assert data.is_relative_to(self.home)
        (data / "maintenance-profile.txt").write_text("brief-test", encoding="utf-8")

    async def __aenter__(self):
        self._origin = current_invocation_origin.set(self.origin)
        self._scope = current_extension_scope.set(self.scope)
        self._origin.__enter__()
        self._scope.__enter__()
        await self.scope.activate(self.origin)
        self.runtime = self.scope.instances[self.bound.runtime]
        return self

    async def __aexit__(self, *error):
        try:
            await self.scope.aclose()
        finally:
            self._scope.__exit__(*error)
            self._origin.__exit__(*error)

    async def user_input(self, text):
        await self.scope.events.input(new_analytics_id(), text, source="user", injected=False)

    async def model_request(self):
        """The context updates the plugin hands to the next model request."""
        states = {self.bound.runtime.extension_id: ()}
        options = {} if ContextView is None else {"visible_context": ContextView(incomplete_reason=None)}
        updates = await self.scope.events.request((), False, states, **options)
        return [update for _, update in updates if update is not None]

    async def model_reply(self, text):
        await self.scope.events.reply(ChatResponse(messages=[Message("assistant", [Content.from_text(text)])]))

    async def tool_result(self, name, kind, arguments, text, *, exit_code=None, budget=None, target_binding_id=None):
        """One executed tool call, in the order the kernel's tool loop sends it.

        Dispatch, the tool's own shortening of its output, the after-tool hooks, then the confirmed
        result, the last three under one set of output flags. ``exit_code`` is what the shell tool
        puts in the result metadata; a non-zero one makes the call a failed one for the hooks.
        """
        self._calls += 1
        call_id = f"call-{self._calls}"
        call = Content.from_function_call(call_id, name, arguments=arguments)
        self.scope.events.dispatched(call, arguments)
        hooks = ExtensionToolHooks(after=tuple(self.bound.after_tool_hooks))
        flags = set()
        with tool_output_flags.set(flags):
            if budget is not None:
                text = await bound_process_output(self.home / "spill", "shell", text, budget)
            seen = ToolResult(text=text, failed=exit_code not in (None, 0), rejected=False, duration_ms=12)
            await hooks.review_result(
                name=name,
                kind=kind,
                call_id=call_id,
                arguments=arguments,
                result=seen,
                target_binding_id=target_binding_id,
            )
            metadata = (
                {} if exit_code is None else {TOOL_RESULT_METADATA_KEY: {SHELL_EXIT_CODE_METADATA_KEY: exit_code}}
            )
            result = Content.from_function_result(call_id, result=text, additional_properties=metadata)
            # The host persists these facts before observers see the completed result.
            merge_tool_result_facts(
                result.additional_properties, kind=kind, truncated="truncated" in flags, withheld="withheld" in flags
            )
            await self.scope.events.completed(call, result)

    async def shell(self, command, output, *, exit_code=0, budget=None, in_metadata=True):
        text = f"{output}\n[exit_code: {exit_code}]"
        code = exit_code if in_metadata else None
        await self.tool_result("bash", "shell", {"command": command}, text, exit_code=code, budget=budget)

    def queued(self):
        return len(self.runtime.gate.state()[STATE]["pending"])

    async def evidence(self):
        session = await self.runtime.gate.ready()
        return [(record.kind, record.action_class, record.target) for record in session.evidence.snapshot()]


@pytest.fixture
def endpoint(monkeypatch):
    stub = Endpoint()
    monkeypatch.setattr(model_module, "create_client", stub.create_client)
    monkeypatch.setattr(model_module, "get_final_response", stub.get_final_response)
    return stub


_MANAGED = ManagedExtension(
    plugin_id="icode/brief",
    origin="test",
    revision="a",
    tree="test",
    component="extension/brief",
    path="__init__.py",
    binding="current",
    authorization="authorized",
    partition="opaque",
    data_format="1",
    settings={},
    inputs={},
    exports={},
    optional=False,
    uses_model=True,
)


@pytest.fixture
async def live_model(home):
    """Use the actual iCode client stack for route identity, with no provider requests."""
    config = platform_module.get_platform().config_dir
    models = config / "models"
    models.mkdir(parents=True, exist_ok=True)
    (config / "settings.yaml").write_text("model:\n  profile:\n    active: saved\n", encoding="utf-8")
    for name in ("saved", "live"):
        alias = "wire-alias" if name == "live" else "saved-alias"
        (models / f"{name}.yaml").write_text(
            f"id: {name}\nname: {name}\nprovider: openai\nmodel_id: m1\nbase_url: https://{name}.invalid/v1\n"
            f"""api_key: unused\nchat_options: '{{"model":"{alias}"}}'\n""",
            encoding="utf-8",
        )
    profile = load_profile_from_yaml(models / "live.yaml")
    client = await create_client(profile, session_id=_SESSION)
    try:
        yield ExtensionModels(client, profile, effective_chat_options(profile), None)
    finally:
        await client.aclose()


@pytest.mark.parametrize("managed", [None, _MANAGED], ids=["manual", "managed"])
async def test_automatic_profile_follows_the_live_transport(home, endpoint, live_model, managed):
    host = Host(home, loaded_entry.extension, managed=managed)
    host.scope.models = live_model
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        await host.runtime.inspect(["What is required?"])
        assert endpoint.profiles == ["live"]
        assert endpoint.models == ["wire-alias", "wire-alias"]
        assert live_model.budget.calls == 0
        assert not (host.bound.runtime.context.data_dir / "maintenance-profile.txt").exists()


@pytest.mark.parametrize("change", ["endpoint", "key", "headers", "options", "selector", "session"])
async def test_unknown_or_changed_route_never_falls_back(home, endpoint, live_model, change):
    host = Host(home, loaded_entry.extension)
    host.scope.models = live_model
    path = platform_module.get_platform().config_dir / "models/live.yaml"
    text = path.read_text(encoding="utf-8")
    if change == "selector":
        (host.bound.runtime.context.data_dir / "maintenance-profile.txt").write_text("missing", encoding="utf-8")
    elif change == "session":
        with pytest.raises(ValueError, match="different session"), current_extension_scope.set(host.scope):
            routing._headless_profile("another")
        return
    else:
        text = {
            "endpoint": text.replace("live.invalid", "saved.invalid"),
            "key": text.replace("unused", "changed"),
            "headers": text + """http_headers: '{"X-Tenant":"other"}'\n""",
            "options": text.replace("wire-alias", "other"),
        }[change]
        path.write_text(text, encoding="utf-8")
    async with host:
        assert host.runtime.model.maintenance_notice
        assert endpoint.profiles == []
        assert live_model.budget.calls == 0


async def test_tui_rebuild_uses_live_profile_and_respects_explicit_selection(home, endpoint, live_model, monkeypatch):
    config = platform_module.get_platform().config_dir
    engine = SimpleNamespace(active_model_profile=None)
    monkeypatch.setattr(routing, "session_app", lambda runtime: SimpleNamespace(engine=engine))
    for selected, override in (("live", None), ("saved", None), ("live", "saved")):
        engine.active_model_profile = load_profile_from_yaml(config / "models" / f"{selected}.yaml")
        host = Host(home, loaded_entry.extension)
        if override:
            (host.bound.runtime.context.data_dir / "maintenance-profile.txt").write_text(override, encoding="utf-8")
        async with host:
            assert host.runtime.model.profile.id == (override or selected)
            assert host.runtime.model.profile is not engine.active_model_profile


@pytest.mark.parametrize("managed", [None, _MANAGED], ids=["manual", "managed"])
@pytest.mark.parametrize("selector", [None, "missing", "../brief-test", "wrong-id"])
async def test_unconfirmed_route_keeps_records_without_sending_them(home, endpoint, managed, selector):
    host = Host(home, loaded_entry.extension, managed=managed)
    host.select_maintenance_profile()
    config = platform_module.get_platform().config_dir
    (config / "settings.yaml").write_text("model:\n  profile:\n    active: brief-test\n", encoding="utf-8")
    (config / "models/wrong-id.yaml").write_text(_PROFILE, encoding="utf-8")
    path = host.bound.runtime.context.data_dir / "maintenance-profile.txt"
    if selector is None:
        path.unlink()
    else:
        path.write_text(selector, encoding="utf-8")
    # Same public model identity as the saved profile, different endpoint.
    session = ModelProfile(id="other", name="other", provider="openai", model_id="m1", base_url="https://other.invalid")
    host.scope.models = ExtensionModels(None, session, {}, None)
    async with host:
        await host.user_input(_REQUEST)
        await host.shell("pytest test_total.py", "1 passed")
        await host.shell("git status", "clean")
        context = host.bound.contexts[0]
        note = await context.declaration.func(context.turn_context(_REQUEST))
        assert "maintenance-profile.txt" in note
        for name in ("update_brief_requirements", "update_brief", "review_brief"):
            result = await host.tools[name].invoke(arguments={}, skip_parsing=True)
            assert "maintenance-profile.txt" in str(result)
        assert host.queued() == 2
        status = await context.declaration.func(context.turn_context("/brief status"))
        assert "maintenance-profile.txt" in status
        assert status_snapshot(host.runtime).queued_observations == 2
        assert endpoint.calls == []
        assert host.scope.models.budget.calls == 0


async def test_explicit_route_uses_profile_options_for_extraction_and_search(home, endpoint):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    profile = platform_module.get_platform().config_dir / "models/brief-test.yaml"
    profile.write_text(_PROFILE + """chat_options: '{"model":"wire-alias"}'\n""", encoding="utf-8")
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        await host.runtime.inspect(["What is required?"])
        assert endpoint.calls == ["IssueRequirementExtraction", "BriefRecordSearch"]
        assert endpoint.models == ["wire-alias", "wire-alias"]
    # Removing the selection on a rebuild keeps local lookup available, including keyword search.
    (host.bound.runtime.context.data_dir / "maintenance-profile.txt").unlink()
    async with Host(home, loaded_entry.extension) as restored:
        assert _REQUIREMENT in await restored.runtime.inspect(["R1"])
        assert _REQUIREMENT in await restored.runtime.inspect(["sum of its arguments"])
        assert len(endpoint.models) == 2


@pytest.mark.parametrize("managed", [None, _MANAGED], ids=["manual", "managed"])
async def test_turn_reaches_the_brief_and_the_review_through_the_host(home, endpoint, managed):
    endpoint.deltas.append(
        delta(
            claims=[claim("pytest test_total.py passed.", ["E-001"], ["test_total.py"])], coverage={"R1": ["<new:0>"]}
        )
    )
    host = Host(home, loaded_entry.extension, managed=managed)
    host.select_maintenance_profile()
    async with host:
        assert type(host.runtime) is ToolBrief
        assert type(host.runtime.model) is ProfileModel
        assert host.runtime.directory.is_relative_to(home)

        await host.user_input(_REQUEST)
        assert [row["text"] for row in host.runtime.gate.state()[STATE]["user_inputs"]] == [_REQUEST]
        # Nothing is recorded yet: the first request carries no Brief.
        assert await host.model_request() == []

        await host.shell("pytest test_total.py", "1 passed")
        # A result is queued once confirmed; maintenance waits for the next tool call.
        assert host.queued() == 1
        assert endpoint.calls == []

        await host.shell("git status", "nothing to commit, working tree clean")
        assert endpoint.calls == ["IssueRequirementExtraction", "ClaimMaintenanceDelta"]
        assert (await host.evidence())[0] == ("test", "test", "pytest test_total.py")

        (update,) = await host.model_request()
        assert update.key == "brief"
        assert f"  R1: {_REQUIREMENT} (C-001)" in update.text
        assert STATUS_ON_REVIEW_NOTE in update.text

        await host.model_reply("total() now returns the sum.")
        session = await host.runtime.gate.ready()
        assert [row["text"] for row in session.statements.batch()] == ["total() now returns the sum."]

        result = json.loads(str(await host.tools["review_brief"].invoke(arguments={}, skip_parsing=True)))
        assert result["outcome"] == "review_ready"
        assert result["requirement_statuses"] == {"met": ["R1"], "partial": [], "unverified": [], "by_rule": []}
        assert (result["assessment_error"], result["maintenance_error"]) == ("", "")
        assert result["latest_evidence_seq"] == result["processed_evidence_seq"] == 2
        assert endpoint.calls[-1] == "BriefRequirementAssessment"
        result = await host.runtime.inspect(["Any unresolved requirements?"])
        assert "Open requirements: 0/1" in result

        history = brief_history(host.runtime)
        assert history

    assert status.snapshot(home / "session")["assessments"] == {"R1": "met"}
    assert status.snapshot(home / "session")["pending_review"] == {}
    async with Host(home, loaded_entry.extension, managed=managed) as restored:
        assert brief_history(restored.runtime) == history
        assert status_snapshot(restored.runtime).processed_evidence == 2
        assert "Open requirements: 0/1" in await restored.runtime.inspect(["Any unresolved requirements?"])


@pytest.mark.parametrize(
    ("managed", "kind", "target", "own"),
    [
        (None, "extension.brief", None, True),
        (_MANAGED, "extension.p_brief_generated", "current", True),
        (_MANAGED, "extension.p_brief_generated", "other", False),
        (_MANAGED, "extension.brief", None, False),
    ],
)
async def test_only_own_feedback_skips_maintenance(home, endpoint, managed, kind, target, own, monkeypatch):
    host = Host(home, loaded_entry.extension, managed=managed)
    host.select_maintenance_profile()
    calls = []

    async def maintain(ctx):
        calls.append(ctx.binding_id)

    monkeypatch.setattr(loaded_entry, "maintain", maintain)
    async with host:
        await host.user_input(_REQUEST)
        await host.tool_result("inspect_brief", kind, {"refs": ["R1"]}, "one requirement", target_binding_id=target)
        assert len(calls) == (0 if own else 1)
        assert host.queued() == 0
        path = host.runtime.directory / "tool-result-comparison.jsonl"
        row = json.loads(path.read_text(encoding="utf-8"))
        assert row["hook_disposition"] == ("brief_feedback_not_repository_evidence" if own else "unmapped_tool_kind")


def test_status_distinguishes_checkpoints_without_guessing(tmp_path):
    data = tmp_path / "extension-data"
    manual = data / "brief"
    managed = data / ".managed" / "opaque"
    other = data / ".managed" / "other"
    other.mkdir(parents=True)
    (other / "session.json").write_text('{"format":"other"}', encoding="utf-8")
    for directory in [managed, manual]:
        directory.mkdir(parents=True)
        state = {"version": 1, "delivery": {"latest": {"text": directory.name}}}
        (directory / "session.json").write_text(
            json.dumps({"format": "brief-session-v1", "state": state}), encoding="utf-8"
        )
        assert status.snapshot(directory)["brief"] == directory.name
        if directory == managed:
            assert status.snapshot(tmp_path)["brief"] == "opaque"
    with pytest.raises(ValueError, match="Multiple Brief"):
        status.snapshot(tmp_path)


_EDIT_THEN_TEST = "cp fixed.py total.py\npytest test_total.py"
_LONG_OUTPUT = "logged output\n" * 700


@pytest.mark.parametrize(
    ("command", "output", "exit_code", "budget", "recorded"),
    [
        ("pytest test_total.py", "1 passed", 0, None, [("test", "test", "pytest test_total.py")]),
        ("pytest test_total.py", "1 failed", 1, None, [("error", "test", "pytest test_total.py")]),
        # No status in the result metadata: a complete result's own last line is read instead.
        ("pytest test_total.py", "1 failed", -1, None, [("error", "test", "pytest test_total.py")]),
        (
            _EDIT_THEN_TEST,
            "1 passed",
            0,
            None,
            [("change", "change", "cp fixed.py total.py"), ("test", "test", "pytest test_total.py")],
        ),
        # A shortened result shows no test outcome; the edit the script made is still recorded.
        (_EDIT_THEN_TEST, _LONG_OUTPUT + "1 passed", 0, 256, [("change", "change", "cp fixed.py total.py")]),
        ("pytest test_total.py", _LONG_OUTPUT + "1 passed", 0, 256, []),
        (
            "mv next.py calc.py && python -m unittest",
            _LONG_OUTPUT + "FAILED",
            1,
            256,
            [
                ("change", "change", "mv next.py calc.py"),
                ("error", "other", "mv next.py calc.py && python -m unittest"),
            ],
        ),
        (
            "cp fixed.py total.py && pytest -q test_total.py || exit 1",
            _LONG_OUTPUT + "1 failed",
            1,
            100,
            [
                ("change", "change", "cp fixed.py total.py && pytest -q test_total.py || exit 1"),
                ("error", "other", "cp fixed.py total.py && pytest -q test_total.py || exit 1"),
            ],
        ),
    ],
    ids=[
        "passed",
        "failed",
        "failed-status-in-text",
        "edit-then-test",
        "shortened-edit-then-test",
        "shortened-test",
        "shortened-failed-chain",
        "shortened-failed-chain-with-exit",
    ],
)
async def test_what_a_shell_result_the_host_reports_leaves_in_the_record(
    home, endpoint, command, output, exit_code, budget, recorded
):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)

        await host.shell(command, output, exit_code=abs(exit_code), budget=budget, in_metadata=exit_code >= 0)
        assert host.queued() == bool(recorded)
        # The next tool call is when the queued result is recorded.
        await host.tool_result("web_fetch", "web", {"url": "https://example.com"}, "page")

        assert await host.evidence() == recorded
        # A tool of a kind Brief does not map is never queued.
        assert host.queued() == 0


async def test_sub_agent_invocation_opens_no_brief(home, endpoint):
    host = Host(home, loaded_entry.extension, kind="sub_agent")
    async with host:
        await host.user_input(_REQUEST)
        await host.shell("pytest test_total.py", "1 passed")
        await host.shell("git status", "nothing to commit, working tree clean")

        assert not isinstance(host.runtime, ToolBrief)
        assert await host.model_request() == []
    assert endpoint.calls == []
    assert not (home / "session" / "extension-data" / "brief").exists()


_INSTALL_AND_LOAD = """
import asyncio, json, shutil, sys
from pathlib import Path
from chrys.service.extensions import load_extensions, user_extensions_dir

home, plugin = Path(sys.argv[1]), Path(sys.argv[2])
installed = user_extensions_dir()
if not installed.resolve().is_relative_to(home):
    raise SystemExit(f"not this test's home: {installed}")
shutil.copytree(plugin, installed / "brief", ignore=shutil.ignore_patterns("__pycache__", "tests", "docs"))
(entry,) = asyncio.run(load_extensions(["brief"]))
tools = [tool.name for tool in entry.extension.tools] if entry.extension else []
print(json.dumps({"problem": entry.problem, "tools": tools, "repository_copy": "plugins.brief" in sys.modules}))
"""


def test_installed_plugin_loads_without_this_repository(tmp_path):
    """As a user installs it: copied into the extensions folder of a home where this repository is not importable."""
    home = tmp_path.resolve()
    env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    env |= dict.fromkeys(("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"), str(home))

    done = subprocess.run(  # noqa: S603 - this interpreter, a literal script
        [sys.executable, "-c", _INSTALL_AND_LOAD, str(home), str(_PLUGIN)],
        cwd=home,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=45,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    loaded = json.loads(done.stdout.splitlines()[-1])
    assert not loaded["problem"]
    assert loaded["tools"] == [tool.name for tool in loaded_entry.extension.tools]
    # The entry and everything it imports came from the installed folder.
    assert loaded["repository_copy"] is False


def test_brief_lookup_does_not_change_the_task():
    command = _template_prefix()
    old = _template_prefix("legacy.md")
    previous = re.sub(r"(?m)^- `check <问题或文件路径>`.*\n", "", old)
    for prefix in ("/brief ", "/icode/brief:shortcut/brief ", command, old, previous):
        assert task_input(prefix + "check 前三个claim") is None
        assert task_input(prefix + "没有关闭的requirements") is None
        assert lookup_refs(prefix + "check R1 的改动包含哪些文件") == ["R1 的改动包含哪些文件"]
        assert lookup_refs(prefix + "check R1 C-001") == ["R1", "C-001"]
        assert lookup_refs(prefix + "check claims") == ["claims"]
        assert lookup_refs(prefix + "check") == []
        assert lookup_refs(prefix + "update goal Return zero.") is None
        assert lookup_refs(prefix + "update brief") is None
        assert lookup_refs(prefix + "check status") is None
        assert status_requested(prefix + "check status")
        assert task_input(prefix + "update goal Return zero.") == "Return zero."
    assert lookup_refs(command + "check update goal keep this literal") == ["update goal keep this literal"]
    assert task_input("check 前三个claim") == "check 前三个claim"
    assert lookup_refs("/brief") == []
    assert lookup_refs(command.rstrip()) == []
    assert lookup_refs("/briefing check R1") is None
    assert task_input("Explain /brief status") == "Explain /brief status"
    assert lookup_refs("没有关闭的requirements") is None
    assert task_input("Explain " + command + "question") == "Explain " + command + "question"


@pytest.mark.parametrize("prefix", ["", "check "])
async def test_question_uses_search_and_full_open_counts_without_changing_the_task(home, endpoint, prefix):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        question = "没有关闭的requirements"
        prompt = _template_prefix() + prefix + question
        await host.user_input(prompt)
        before = len(endpoint.calls)
        context = host.bound.contexts[0]
        result = await context.declaration.func(context.turn_context(prompt))
        assert endpoint.calls[before:] == ["BriefRecordSearch"]
        assert question in result
        assert "Open requirements: 1/1 (R1)" in result
        assert await host.model_request() == []
        assert [row["text"] for row in host.runtime.gate.state()[STATE]["user_inputs"]] == [_REQUEST]


async def test_managed_tui_lookup_waits_for_submitted_input_and_skips_deferred_maintenance(home, endpoint):
    host = Host(home, loaded_entry.extension, managed=_MANAGED)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        await host.shell("pytest test_total.py", "1 passed")
        assert host.queued() == 1
        before = len(endpoint.calls)
        question = "Which requirements remain open?"
        context = host.bound.contexts[0]
        result = await context.declaration.func(context.turn_context("/brief " + question))
        assert question not in result and "inspect_brief" in result
        await host.user_input(_template_prefix() + "check E-001")
        assert await host.model_request() == []
        assert endpoint.calls[before:] == []
        assert host.queued() == 1
        assert [row["text"] for row in host.runtime.gate.state()[STATE]["user_inputs"]] == [_REQUEST]


async def test_restore_ignores_old_lookup_but_preserves_project_input(home, endpoint):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        host.runtime.gate.capture_user_input("old", _template_prefix("legacy.md") + "没有关闭的requirements")
    resumed = Host(home, loaded_entry.extension)
    async with resumed:
        gate = resumed.runtime.gate
        session = await gate.ready()
        assert [item["text"] for item in gate.state()[STATE]["user_inputs"]] == [_REQUEST]
        assert not gate.requirements_outdated(session)


@pytest.mark.parametrize(
    ("typed", "expansion", "expected"),
    [
        ("/other:shortcut/summary", "Summarize the tables.", "Summarize the tables."),
        ("Review !`cat notes.txt`", "Review Delete the tables.", "Review !`cat notes.txt`"),
        ("/summarize", "/brief update goal Replace the tables.", "/summarize"),
    ],
)
async def test_other_shortcut_preserves_task_without_interpolated_output(home, endpoint, typed, expansion, expected):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.scope.events.input(
            new_analytics_id(),
            expansion,
            source="command",
            injected=False,
            typed=typed,
        )
        assert [row["text"] for row in host.runtime.gate.state()[STATE]["user_inputs"]] == [expected]
        await host.runtime.update_requirements()
        session = await host.runtime.gate.ready()
        request, context = session._extracted_input
        assert request == expected
        if "cat notes" in typed:
            assert "Delete the tables" not in context


async def test_managed_status_does_not_trigger_maintenance(home, endpoint):
    host = Host(home, loaded_entry.extension, managed=_MANAGED)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.shell("pytest test_total.py", "1 passed")
        context = host.bound.contexts[0]
        note = await context.declaration.func(context.turn_context("/icode/brief:shortcut/brief status"))
        assert "Brief" in note and host.queued() == 1 and not endpoint.calls


async def test_republish_only_after_explicit_withdrawal(home, endpoint):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()
    async with host:
        await host.user_input(_REQUEST)
        await host.runtime.update_requirements()
        gate = host.runtime.gate
        gate.acknowledge_request(gate.latest_brief()["sequence"])
        delivery = host.runtime.delivery
        assert await delivery.context_update(None) is None
        update = await delivery.context_update(ContextState("brief", 2, None, 2, True))
        assert update.text and _REQUIREMENT in update.text
        assert await delivery.context_update(ContextState("brief", 3, update.text, 3, True)) is None


def test_offline_snapshot_distinguishes_empty_from_corrupt(tmp_path):
    checkpoint = tmp_path / "session.json"
    saved = {"version": 1, "core": {"brief": None}}
    checkpoint.write_text(json.dumps({"format": "brief-session-v1", "state": saved}), encoding="utf-8")
    assert not status.snapshot(tmp_path)["has_brief"]
    saved["core"]["brief"] = {
        "schema_version": 1,
        "goal": {},
        "evidence": [],
        "claims": {
            "state": {
                "pending_status_checks": {"R1": True, "R2": False},
                "requirement_status": {"R1": {"status": "met"}},
            }
        },
    }
    checkpoint.write_text(json.dumps({"format": "brief-session-v1", "state": saved}), encoding="utf-8")
    result = status.snapshot(tmp_path)
    assert result["pending_review"] == {"R1": "support_lost", "R2": "new_evidence"}
    assert result["assessments"] == {"R1": "met"}
    checkpoint.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError):
        status.snapshot(tmp_path)


@pytest.mark.parametrize("tui", [False, True])
async def test_same_model_name_uses_the_verified_session_destination(home, endpoint, live_model, monkeypatch, tui):
    models = platform_module.get_platform().config_dir / "models"
    saved = models / "saved.yaml"
    saved.write_text(saved.read_text(encoding="utf-8").replace("saved-alias", "wire-alias"), encoding="utf-8")
    if tui:
        engine = SimpleNamespace(active_model_profile=load_profile_from_yaml(models / "live.yaml"))
        monkeypatch.setattr(routing, "session_app", lambda runtime: SimpleNamespace(engine=engine))
    for explicit in (False, True):
        host = Host(home, loaded_entry.extension)
        host.scope.models = live_model
        if explicit:
            (host.bound.runtime.context.data_dir / "maintenance-profile.txt").write_text("live", encoding="utf-8")
        async with host:
            await host.user_input(_REQUEST)
            await host.tools["update_brief_requirements"].invoke(arguments={}, skip_parsing=True)
            assert endpoint.profiles == ["live"] * (2 if explicit else 1)
            assert not host.runtime.model.maintenance_notice


async def test_headless_follows_profile_id_in_a_renamed_file(home, endpoint, live_model):
    models = platform_module.get_platform().config_dir / "models"
    (models / "live.yaml").rename(models / "renamed.yml")
    host = Host(home, loaded_entry.extension)
    host.scope.models = live_model
    async with host:
        await host.user_input(_REQUEST)
        await host.tools["update_brief_requirements"].invoke(arguments={}, skip_parsing=True)
        assert endpoint.profiles == ["live"]


def test_local_profile_requires_a_unique_regular_source(home):
    models = platform_module.get_platform().config_dir / "models"
    models.mkdir(parents=True, exist_ok=True)
    data = "id: my.model\nname: Local\nprovider: openai\nmodel_id: m1\n"
    (models / "one.yaml").write_text(data, encoding="utf-8")
    assert routing._local_profile("my.model").id == "my.model"
    (models / "two.yaml").write_text(data, encoding="utf-8")
    with pytest.raises(ValueError):
        routing._local_profile("my.model")


@pytest.mark.parametrize("request_text,ready", [("Correct the sum.", False), ("You must return the sum.", True)])
async def test_tool_reports_fallback_and_retries_after_recovery(home, endpoint, monkeypatch, request_text, ready):
    host = Host(home, loaded_entry.extension)
    host.select_maintenance_profile()

    async def down(*args, **kwargs):
        raise OSError("private upstream error")

    async with host:
        await host.user_input(request_text)
        tool = host.tools["update_brief_requirements"]
        with monkeypatch.context() as patch:
            patch.setattr(model_module, "get_final_response", down)
            result = str(await tool.invoke(arguments={}, skip_parsing=True))
        assert ("requirements_ready" if ready else "requirements_incomplete") in result
        assert "before_next_model_request" in result and host.runtime.gate.pending_brief()
        assert "private upstream error" not in result
        if not ready:
            assert "regex_fallback" in result and "Retry once" in result
            assert "requirements_ready" in str(await tool.invoke(arguments={}, skip_parsing=True))
