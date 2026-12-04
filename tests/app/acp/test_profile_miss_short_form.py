# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A profile miss keeps its parse reason inside the one-line JSON-RPC message.

A ``message`` is cut to 500 characters, and the selector is the only part of the
sentence a caller can make arbitrarily long, so the budget has to survive the
selector: the reason a file could not be read is what the reader actually needs.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from acp import RequestError

from chrys.app.acp import session_manager as session_manager_module
from chrys.app.acp.errors import INVALID_PARAMS_CODE, invalid_params, one_line
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionError, AcpSessionManager, ManagedSession
from chrys.foundation.events.bus import EventBus
from chrys.foundation.i18n import DisplaySequence
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.acp._session_manager_fakes import _InjectHost, _profile_manager

_LONG_SELECTOR = "ghost" + "\r\n" * 500
"""Long enough that a selector left unfolded spends the whole one-line budget.

500 folded breaks cost 499 characters of the 500 a ``message`` may show, so the
path and the parse reason only survive if the selector was folded first.
"""


def _model_registry(directory: Path) -> ModelProfileRegistry:
    """A registry loaded from *directory* that keeps it as its user directory."""
    registry = ModelProfileRegistry()
    target, scan = registry.read_profiles(directory)
    registry.install_profiles(target, scan)
    return registry


def _manager_with_active_session(model_registry: ModelProfileRegistry, cwd: Path) -> AcpSessionManager:
    """A manager whose one live session lets ``set_model_profile`` reach the model lookup."""
    agent_registry = AgentProfileRegistry()
    agent_registry.register(AgentProfile(name="Code"))
    manager = _profile_manager("Code", agent_registry, model_registry)
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(cwd),
        profile_name="Code",
        host=_InjectHost(EventBus(), is_turn_active=False),  # ty: ignore[invalid-argument-type]
    )
    return manager


def _plant_model(directory: Path, profile_id: str, name: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{profile_id}.yaml").write_text(
        f'id: {profile_id}\nname: "{name}"\nprovider: mock\nmodel_id: {profile_id}-model\n',
        encoding="utf-8",
    )


def _broken_model(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    broken = directory / "broken.yaml"
    broken.write_text("id: [unclosed\n", encoding="utf-8")
    return broken


def test_short_profile_miss_folds_every_break_out_of_the_selector() -> None:
    """``str.split()`` folds CR, LF, U+2028 and padding, which is what keeps one line."""
    short = session_manager_module._short_profile_miss("Model profile", " a\r\nb\u2028c\t", None)

    assert short == 'Model profile not found: "a b c".'


def test_short_profile_miss_keeps_the_reason_after_the_base_clause() -> None:
    """The unreadable files survive; the available list is not part of the short form."""
    sentence = session_manager_module._short_profile_miss(
        "Model profile", "ghost", DisplaySequence(("a.yaml (Invalid YAML)", "b.yaml (OSError)"))
    )

    assert sentence == (
        'Model profile not found: "ghost". Could not read these profile files: a.yaml (Invalid YAML), b.yaml (OSError).'
    )


def test_short_profile_miss_keeps_a_trailing_dot_of_the_selector() -> None:
    """A selector that ends in a period must not read as the same selector without one."""
    bare = session_manager_module._short_profile_miss("Agent profile", "ghost", None)
    dotted = session_manager_module._short_profile_miss("Agent profile", "ghost.", None)

    assert bare != dotted
    assert 'ghost"' in bare and 'ghost."' in dotted


def test_short_profile_miss_folds_a_break_inside_a_file_name() -> None:
    """POSIX allows a newline in a name; it must not reach a one-line ``message``."""
    sentence = session_manager_module._short_profile_miss(
        "Agent profile", "ghost", DisplaySequence(("odd\nname.yaml (Invalid YAML)",))
    )

    assert "\n" not in sentence
    assert "odd name.yaml (Invalid YAML)" in sentence


def test_short_profile_miss_without_notes_is_the_base_clause_alone() -> None:
    """A readable directory explains nothing, so the sentence stops at the dismissal."""
    assert session_manager_module._short_profile_miss("Agent profile", "ghost", None) == (
        'Agent profile not found: "ghost".'
    )


async def test_long_model_selector_keeps_the_reason_on_one_line(tmp_path: Path) -> None:
    """``session/set_model`` used to send the whole sentence as the message.

    The selector's line breaks reached the sentence unfiltered, and whichever cut
    ran first then threw away the path and the parse reason — the only parts the
    reader cannot guess — before the available list.
    """
    broken = _broken_model(tmp_path)
    _plant_model(tmp_path, "m1", "Model")
    manager = _manager_with_active_session(_model_registry(tmp_path), tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)

    with pytest.raises(RequestError) as failed:
        await server.set_session_model(_LONG_SELECTOR, "s1")

    message = str(failed.value)
    assert failed.value.code == INVALID_PARAMS_CODE
    assert "\n" not in message
    assert "\r" not in message
    assert len(message) <= 501
    assert "Could not read these profile files" in message
    assert str(broken) in message
    # The list is the part that would have filled the budget, so it stays in ``details``.
    assert "Available model profiles" not in message
    details = failed.value.data["details"]
    assert isinstance(details, str)
    assert "Available model profiles: Model (m1)" in details
    assert str(broken) in details


def test_agent_profile_miss_carries_a_shorter_reason_only_form(tmp_path: Path) -> None:
    """The ACP agent path shares the CLI sentence, so it needs its own short form too."""
    broken = tmp_path / "broken.yaml"
    broken.write_text("name: [unclosed\n", encoding="utf-8")
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    registry.register(AgentProfile(name="Kept"))

    error = session_manager_module._agent_profile_not_found("broken", registry)

    assert error.short_message is not None
    assert len(error.short_message) < len(str(error))
    assert "Could not read these profile files" in error.short_message
    assert str(broken) in error.short_message
    assert "Available" not in error.short_message
    # The long text keeps answering "which name did you mean".
    assert "Available profiles" in str(error)


async def test_agent_profile_miss_wire_message_is_the_short_form(tmp_path: Path) -> None:
    """What the client reads is the reason; the available list stays in ``details``."""
    broken = tmp_path / "broken.yaml"
    broken.write_text("name: [unclosed\n", encoding="utf-8")
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    registry.register(AgentProfile(name="Kept"))
    server = ChrysAcpServer(_profile_manager("Kept", registry), initial_vision=False)

    with pytest.raises(RequestError) as failed:
        await server.ext_method("profiles/agents/read", {"name": "broken"})

    message = str(failed.value)
    assert failed.value.code == INVALID_PARAMS_CODE
    assert "\n" not in message
    assert "Could not read these profile files" in message
    assert str(broken) in message
    assert "Available profiles" not in message
    details = failed.value.data["details"]
    assert isinstance(details, str)
    assert "Available profiles" in details


def test_one_line_folds_crlf_and_bare_cr() -> None:
    assert one_line("a\r\nb\rc\nd") == "a b c d"


def test_invalid_params_folds_line_breaks_before_the_cut() -> None:
    """A YAML ``details`` quotes its source line; the cut must not land on the break.

    The reason sat on the second line, so taking the first non-blank line alone
    dropped it even when the whole text would have fit.
    """
    details = "Model profile not found: broken.\nCould not read these profile files: " + "a" * 600

    message = str(invalid_params({"details": details}))

    assert "\n" not in message
    assert "\r" not in message
    assert len(message) <= 501
    assert "Could not read these profile files" in message


def test_invalid_params_folds_breaks_in_an_explicit_message() -> None:
    """The shorter wording travels as ``message``, and that branch folds too.

    ``message`` is the hint a caller passes to keep a long ``details`` out of the
    one-line field; it can still be multiline, and the reason sits after a break.
    """
    text = "P" * 400 + "\n" + "Could not read these profile files: broken.yaml (Invalid YAML)"

    message = str(invalid_params({"message": text}))

    assert "\n" not in message
    assert "\r" not in message
    assert "Could not read these profile files" in message
    assert len(message) <= 501


class _RecordingRegistry:
    """A registry double that records the directory ``load_all`` is handed."""

    def __init__(self, user_directory: Path | None) -> None:
        self.user_directory = user_directory
        self.loaded_from: list[Path | None] = []

    def list_names(self) -> list[str]:
        return []

    def list_ids(self) -> list[str]:
        return []

    def load_all(self, user_dir: Path | None = None) -> int:
        self.loaded_from.append(user_dir)
        return 0


def test_load_registries_passes_the_directory_each_registry_owns() -> None:
    """``load_all()`` defaults to the host directory, which would hide a given one."""
    agents_dir = Path("/profiles/agents")
    models_dir = Path("/profiles/models")
    agent_registry = _RecordingRegistry(agents_dir)
    model_registry = _RecordingRegistry(models_dir)
    host = object.__new__(ChrysSessionHost)
    host._agent_registry = agent_registry  # type: ignore[assignment]
    host._model_registry = model_registry  # type: ignore[assignment]
    host._workspace_id = None

    host._load_registries_if_needed()

    assert agent_registry.loaded_from == [agents_dir]
    assert model_registry.loaded_from == [models_dir]


def test_load_registries_keeps_the_profiles_of_a_given_directory(tmp_path: Path, monkeypatch) -> None:
    """The behavioral form: a registry built on another directory keeps that directory.

    A directory holding only an unreadable file loads nothing, so the "reload if
    empty" path runs — and it must re-read the same directory, not the host one.
    """
    owned = tmp_path / "owned"
    _broken_model(owned)
    host_default = tmp_path / "host-default"
    _plant_model(host_default, "m1", "HostModel")
    monkeypatch.setattr("chrys.service.profiles.models.registry._default_user_dir", lambda: host_default)
    model_registry = ModelProfileRegistry()
    model_registry.load_all(owned)
    assert model_registry.list_ids() == []

    agent_registry = AgentProfileRegistry()
    agent_registry.register(AgentProfile(name="Code"))
    host = object.__new__(ChrysSessionHost)
    host._agent_registry = agent_registry
    host._model_registry = model_registry
    host._workspace_id = None

    host._load_registries_if_needed()

    assert model_registry.list_ids() == []
    assert model_registry.user_directory == owned


def test_load_registries_keeps_the_agent_directory_of_a_given_directory(tmp_path: Path, monkeypatch) -> None:
    """The same rule on the agent side: the directory a registry was built on survives.

    The directory holds *only* the unreadable file, so ``list_names()`` is empty and
    the reload branch runs; a reload that fell back to the host default would leave
    ``user_directory`` there and the diagnostic below would name no file at all.
    """
    owned = tmp_path / "owned"
    owned.mkdir()
    broken = owned / "broken.yaml"
    broken.write_text("a: b: c\n", encoding="utf-8")
    host_default = tmp_path / "host-default"
    host_default.mkdir()
    monkeypatch.setattr("chrys.service.profiles.agents.registry._default_user_dir", lambda: host_default)
    agent_registry = AgentProfileRegistry()
    agent_registry.load_user_profiles(owned)
    assert agent_registry.list_names() == []
    model_registry = ModelProfileRegistry()
    model_registry.register(ModelProfile(id="m1", name="Mock", provider="mock", model_id="m1-model"))
    host = object.__new__(ChrysSessionHost)
    host._agent_registry = agent_registry
    host._model_registry = model_registry
    host._workspace_id = None

    host._load_registries_if_needed()

    assert agent_registry.user_directory == owned
    assert agent_registry.list_names(), "the builtins must still load from the given directory"
    error = session_manager_module._agent_profile_not_found("broken", agent_registry)
    for text in (str(error), error.short_message):
        assert text is not None
        assert "broken.yaml" in text
        assert "Invalid YAML at line 1, column 5" in text
        assert "\n" not in text


def test_acp_load_registries_keeps_the_agent_directory_of_a_given_directory(tmp_path: Path, monkeypatch) -> None:
    """``AcpSessionManager.load_registries()`` has the same rule for its agent half.

    The ACP entry point reloads on its own before a read, so an agent registry built
    on another directory loses its files there too unless the reload keeps it.
    """
    owned = tmp_path / "owned"
    owned.mkdir()
    broken = owned / "broken.yaml"
    broken.write_text("a: b: c\n", encoding="utf-8")
    host_default = tmp_path / "host-default"
    host_default.mkdir()
    monkeypatch.setattr("chrys.service.profiles.agents.registry._default_user_dir", lambda: host_default)
    agent_registry = AgentProfileRegistry()
    agent_registry.load_user_profiles(owned)
    model_registry = ModelProfileRegistry()
    model_registry.register(ModelProfile(id="m1", name="Mock", provider="mock", model_id="m1-model"))
    manager = _profile_manager("Code", agent_registry, model_registry)

    with pytest.raises(AcpSessionError) as info:
        manager.read_agent_profile("broken")

    assert agent_registry.user_directory == owned
    assert "broken.yaml" in str(info.value)
    assert info.value.short_message is not None
    assert "broken.yaml" in info.value.short_message
