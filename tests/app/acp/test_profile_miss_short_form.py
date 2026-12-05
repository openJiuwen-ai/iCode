# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A profile miss says everything it can inside the one-line JSON-RPC message.

A ``message`` is cut to 500 characters.  The full sentence is what a reader needs —
the names they might have meant and the reason a file could not be read — so it is
sent as it stands whenever it fits, and only a sentence that would be cut falls back
to the compact form, where the selector and the file paths are what give up space.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from acp import RequestError

from chrys.app.acp import session_manager as session_manager_module
from chrys.app.acp.errors import INVALID_PARAMS_CODE, fits_message, invalid_params, one_line
from chrys.app.acp.server import ChrysAcpServer
from chrys.app.acp.session_manager import AcpSessionError, AcpSessionManager, ManagedSession
from chrys.foundation.events.bus import EventBus
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.file_scan import ProfileDirScan, ProfileFileIssue
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from tests.app.acp._session_manager_fakes import _InjectHost, _profile_manager

_LONG_SELECTOR = "x" * 520
"""One unbroken token: nothing about it can be folded away, so it really fills the budget.

A selector of only line breaks folds to almost nothing and would exercise the full
sentence instead of the compact one; the fold itself is covered by the unit tests
below, which can assert the folded text directly.
"""


def _unreadable_scan(tmp_path: Path, *files: tuple[str, str]) -> ProfileDirScan[object]:
    """A directory scan whose ``invalid`` holds one file per ``(name, reason)`` pair."""
    scan = ProfileDirScan[object](directory=tmp_path)
    for name, reason in files:
        scan.invalid[tmp_path / name] = ProfileFileIssue("YAML 1:1", reason)
    return scan


def _note_sized(note_len: int, tag: str) -> tuple[str, str]:
    """A file whose note ``<name> (Invalid YAML)`` is exactly *note_len* characters long."""
    suffix = " (Invalid YAML)"
    return (f"{tag}{'a' * (note_len - len(tag) - len(suffix) - len('.yaml'))}.yaml", "Invalid YAML")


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


def test_compact_profile_miss_folds_every_break_out_of_the_selector() -> None:
    """``str.split()`` folds CR, LF, U+2028 and padding, which is what keeps one line."""
    compact = session_manager_module._compact_profile_miss("Model profile", " a\r\nb\u2028c\t", None)

    assert compact == 'Model profile not found: "a b c".'


def test_compact_profile_miss_keeps_the_reason_after_the_base_clause(tmp_path: Path) -> None:
    """The unreadable files survive by name; the available list is not part of the compact form."""
    scan = _unreadable_scan(tmp_path, ("a.yaml", "Invalid YAML"), ("b.yaml", "OSError"))

    sentence = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    assert sentence == (
        'Model profile not found: "ghost". Could not read these profile files: a.yaml (Invalid YAML), b.yaml (OSError).'
    )


def test_compact_profile_miss_keeps_a_trailing_dot_of_the_selector() -> None:
    """A selector that ends in a period must not read as the same selector without one."""
    bare = session_manager_module._compact_profile_miss("Agent profile", "ghost", None)
    dotted = session_manager_module._compact_profile_miss("Agent profile", "ghost.", None)

    assert bare != dotted
    assert 'ghost"' in bare and 'ghost."' in dotted


def test_compact_profile_miss_folds_a_break_inside_a_file_name(tmp_path: Path) -> None:
    """POSIX allows a newline in a name; it must not reach a one-line ``message``."""
    scan = _unreadable_scan(tmp_path, ("odd\nname.yaml", "Invalid YAML"))

    sentence = session_manager_module._compact_profile_miss("Agent profile", "ghost", scan)

    assert "\n" not in sentence
    assert "odd name.yaml (Invalid YAML)" in sentence


def test_compact_profile_miss_without_notes_is_the_base_clause_alone() -> None:
    """A readable directory explains nothing, so the sentence stops at the dismissal."""
    assert session_manager_module._compact_profile_miss("Agent profile", "ghost", None) == (
        'Agent profile not found: "ghost".'
    )


async def test_long_model_selector_keeps_the_reason_on_one_line(tmp_path: Path) -> None:
    """``session/set_model`` used to send the whole sentence as the message.

    A selector nobody can have typed reaches the message whole, and the 500-character
    cut then throws away the path and the parse reason — the only parts the reader
    cannot guess — before the available list.
    """
    _broken_model(tmp_path)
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
    assert "broken.yaml" in message
    # The list is the part that would have filled the budget, so it stays in ``details``.
    assert "Available model profiles" not in message
    details = failed.value.data["details"]
    assert isinstance(details, str)
    assert "Available model profiles: Model (m1)" in details
    assert str(tmp_path / "broken.yaml") in details


def test_long_absolute_path_keeps_the_parse_reason(tmp_path: Path) -> None:
    """A deep profile directory must not spend the budget on a path nobody reads.

    The directory part of a path is the same for every file in it, so the compact
    summary keeps only the base name and gives the parse reason the space; the whole
    path stays in ``details``.
    """
    deep = tmp_path.joinpath(*(f"a-long-directory-name-{index}" for index in range(20)))
    scan = _unreadable_scan(deep, ("broken.yaml", "Invalid YAML at line 1, column 2"))

    compact = session_manager_module._compact_profile_miss("Model profile", "broken", scan)

    assert len(compact) <= 501
    assert "Invalid YAML" in compact
    assert "broken.yaml" in compact
    # The prefix proves the base name was used: the directory is nowhere in the text.
    assert "a-long-directory-name" not in compact


def test_wall_of_selector_keeps_the_parse_reason(tmp_path: Path) -> None:
    """520 characters with no break in them cannot be folded, so they are what gets cut."""
    scan = _unreadable_scan(tmp_path, ("broken.yaml", "Invalid YAML at line 1, column 2"))

    compact = session_manager_module._compact_profile_miss("Model profile", "x" * 520, scan)

    assert len(compact) <= 501
    assert "Invalid YAML" in compact
    assert "broken.yaml" in compact
    # The selector is the tail's only lossy part, and the ellipsis marks where.
    assert '…"' in compact
    assert "x" * 520 not in compact


_SURROGATE_SELECTOR = "\udcff" * 520
"""A client may send a lone surrogate in JSON; on the wire each one spends six characters."""


def test_a_wall_of_surrogates_still_keeps_the_reason(tmp_path: Path) -> None:
    """Counting code points would let 520 surrogates escape to 3120 characters and eat the reason.

    The budget is spent on the escaped text, so the selector has to be measured after
    ``json_text`` spelled it — this is the case that showed a message of exactly 500
    characters with no reason in it at all.
    """
    scan = _unreadable_scan(tmp_path, ("broken.yaml", "Invalid YAML at line 1, column 2"))

    compact = session_manager_module._compact_profile_miss("Model profile", _SURROGATE_SELECTOR, scan)
    message = str(invalid_params({"message": compact, "details": "Model profile not found."}))

    assert fits_message(compact)
    assert len(message) <= 500
    assert "Invalid YAML" in message
    assert "broken.yaml" in message


def test_a_path_with_undecodable_bytes_still_fits(tmp_path: Path) -> None:
    """A POSIX name with undecodable bytes reaches the message as lone surrogates, six characters each."""
    files = tuple((f"broken-{index:02}-\udcff\udcff.yaml", "Invalid YAML at line 1, column 2") for index in range(10))
    scan = _unreadable_scan(tmp_path, *files)

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    assert fits_message(compact)
    assert "Invalid YAML" in compact


def test_a_note_longer_than_the_budget_keeps_its_reason(tmp_path: Path) -> None:
    """One note can outgrow the whole budget on its own, and ``(reason)`` is at its end."""
    scan = _unreadable_scan(tmp_path, ("z" * 400 + ".yaml", "Invalid YAML at line 1, column 2"))

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    assert fits_message(compact)
    assert "Invalid YAML at line 1, column 2)" in compact


def test_the_omitted_marker_counts_every_note_it_cannot_show(tmp_path: Path) -> None:
    """A list that stops without ``(+N more)`` reads as complete, and that is the misreading to avoid.

    Five notes, two of which fit whole.  The marker fits in what the fill left over, so
    no note is given back here; the shape where the marker does cost a note — and the
    sentence falls to the tail of the first reason — is
    :func:`test_the_marker_gives_the_last_note_back_when_it_cannot_sit_beside_it`.
    """
    scan = _unreadable_scan(
        tmp_path,
        _note_sized(200, "n1"),
        _note_sized(205, "n2"),
        _note_sized(28, "n3"),
        _note_sized(28, "n4"),
        _note_sized(28, "n5"),
    )

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)
    message = str(invalid_params({"message": compact, "details": "D"}))

    assert fits_message(compact)
    # The three that do not fit are counted, not dropped; nothing had to give room back.
    assert "(+3 more)" in message
    assert message.count("(Invalid YAML)") == 2


def test_the_marker_gives_the_last_note_back_when_it_cannot_sit_beside_it(tmp_path: Path) -> None:
    """The one shape where the marker costs the note that was already kept.

    The first note fits whole, so the fill keeps it; the marker then does not fit beside
    it, and paying for the marker empties the kept list.  Nothing is left to show whole,
    so the first reason's tail stands in, with the count beside it.

    This is the only reachable path whose sentence is built by the final fallback rather
    than by the "first note does not fit" early return, so without it that branch could
    lose the reason or the count with every other test still green.
    """
    scan = _unreadable_scan(tmp_path, ("a" * 400 + ".yaml", "Invalid YAML"), ("b.yaml", "OSError"))

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)
    message = str(invalid_params({"message": compact, "details": "D"}))

    assert fits_message(compact)
    # A whole note would follow the colon directly; the ellipsis is what marks the tail.
    assert "Could not read these profile files: …" in message
    assert "Invalid YAML" in message
    assert "(+1 more)" in message
    # The smaller note explains less, so it is the one the count stands in for.
    assert "b.yaml" not in message


def test_notes_that_never_fit_whole_keep_the_first_reason_and_the_count(tmp_path: Path) -> None:
    """When no whole note fits, the tail of the first reason stands in for the list.

    The reason sits at the end of a note, so its tail is what a reader can act on; the
    other two files are counted rather than dropped, because a list that stops without
    the count reads as complete.
    """
    scan = _unreadable_scan(tmp_path, _note_sized(500, "n1"), _note_sized(500, "n2"), _note_sized(500, "n3"))

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    assert fits_message(compact)
    assert "Could not read these profile files: …" in compact
    assert "Invalid YAML" in compact
    assert "(+2 more)" in compact


def test_a_note_too_big_to_show_whole_is_not_replaced_by_a_smaller_one(tmp_path: Path) -> None:
    """The sort puts the parse reason first; a note that does not fit whole must not lose its place.

    Filling the budget with the smaller ``OSError`` note would answer with a file that
    explains less than the one the reviewer came for, which is the same lost reason the
    long-selector case had — reached through the note instead of the selector.
    """
    scan = _unreadable_scan(
        tmp_path,
        ("a" * 440 + ".yaml", "Invalid YAML at line 2, column 1"),
        ("b.yaml", "OSError: no such file"),
    )

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    message = str(invalid_params({"message": compact, "details": "D"}))
    assert fits_message(compact)
    assert "Invalid YAML at line 2, column 1" in message
    assert "more)" in message
    # The smaller note explains less, so it is the one that has to go.
    assert "b.yaml" not in message


def test_one_note_that_never_fits_gets_no_count(tmp_path: Path) -> None:
    """With nothing to count there is no marker, and the sentence still names the file."""
    scan = _unreadable_scan(tmp_path, ("z" * 480 + ".yaml", "Invalid YAML at line 2, column 1"))

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    message = str(invalid_params({"message": compact, "details": "D"}))
    assert fits_message(compact)
    assert "Invalid YAML at line 2, column 1" in message
    assert "(+" not in message
    assert not message.endswith("Could not read these profile files: ")


def test_a_first_note_that_fits_keeps_the_rest_counted(tmp_path: Path) -> None:
    """The ordinary path: as many notes as fit, the first one included, and the rest counted."""
    scan = _unreadable_scan(
        tmp_path,
        ("broken.yaml", "Invalid YAML at line 1, column 2"),
        *((f"{tag}-{'o' * 180}.yaml", "OSError") for tag in ("n1", "n2", "n3", "n4")),
    )

    compact = session_manager_module._compact_profile_miss("Model profile", "ghost", scan)

    message = str(invalid_params({"message": compact, "details": "D"}))
    assert fits_message(compact)
    assert "Invalid YAML at line 1, column 2" in message
    assert "broken.yaml" in message
    assert "n1-" in message
    assert "more)" in message


@pytest.mark.parametrize("note_count", [0, 1, 10, 50])
@pytest.mark.parametrize(
    "selector",
    ["ghost", "x" * 79, "x" * 80, "x" * 81, "x" * 520, _SURROGATE_SELECTOR, "😀" * 300],
)
def test_the_compact_form_always_fits_the_wire(tmp_path: Path, selector: str, note_count: int) -> None:
    """Whatever a selector or a note list grows into, the cut must never be what shortens it.

    A structural guard rather than a single case: it holds for every combination of
    the shapes the two inputs take, so adding a field to the sentence later fails here
    instead of silently pushing the reason past 500 characters again.
    """
    scan = _unreadable_scan(
        tmp_path, *((f"broken-{index:02}.yaml", "Invalid YAML at line 1, column 2") for index in range(note_count))
    )

    compact = session_manager_module._compact_profile_miss("Model profile", selector, scan if note_count else None)

    assert fits_message(compact)
    if note_count:
        # Fitting is not enough: the fallback that keeps a sentence short also drops the
        # reason, so the reason is what tells a shrunken budget from a working one.
        assert "Invalid YAML" in compact, (
            "fits_message is only 'not cut': the fallback shortens the sentence by "
            "dropping the reason, so a compact form can fit and still lose the one "
            "thing it exists to carry. Do not delete this as redundant."
        )


async def test_full_sentence_keeps_available_list_when_it_fits() -> None:
    """A typo costs one character; the names a reader might have meant cost a sentence.

    The reviewer's case: a corrupted profile file made ``message`` the compact form
    for every miss, so a plain typo lost the list that is the only hint it gets.
    """
    registry = AgentProfileRegistry()
    registry.load_builtins()
    server = ChrysAcpServer(_profile_manager("Code", registry), initial_vision=False)
    manager = server._manager
    manager._sessions["s1"] = ManagedSession(  # type: ignore[assignment]
        session_id="s1",
        cwd=str(Path.cwd()),
        profile_name="Code",
        host=_InjectHost(EventBus(), is_turn_active=False),  # ty: ignore[invalid-argument-type]
    )

    with pytest.raises(RequestError) as failed:
        await server.ext_method("session/switch_agent", {"sessionId": "s1", "agentProfile": "typo"})

    message = str(failed.value)
    assert failed.value.code == INVALID_PARAMS_CODE
    assert "Available profiles: Code, Explore, General, QA" in message
    assert len(message) <= 501
    details = failed.value.data["details"]
    assert isinstance(details, str)
    assert "Available profiles: Code, Explore, General, QA" in details


async def test_model_miss_keeps_available_list_when_it_fits(tmp_path: Path) -> None:
    """The same rule on the model side: a readable directory explains nothing, so nothing is cut."""
    _plant_model(tmp_path, "m1", "Model")
    manager = _manager_with_active_session(_model_registry(tmp_path), tmp_path)
    server = ChrysAcpServer(manager, initial_vision=False)

    with pytest.raises(RequestError) as failed:
        await server.set_session_model("ghost", "s1")

    message = str(failed.value)
    assert failed.value.code == INVALID_PARAMS_CODE
    assert "Available model profiles: Model (m1)" in message
    assert len(message) <= 501
    details = failed.value.data["details"]
    assert isinstance(details, str)
    assert "Available model profiles: Model (m1)" in details


def test_a_sentence_at_the_budget_is_sent_whole_and_one_past_it_is_not(tmp_path: Path) -> None:
    """The verdict has to be exact at the boundary, or a word is cut off the long cases.

    ``summary`` keeps 500 characters and marks a cut with an ellipsis, so a sentence
    of 500 must arrive unchanged and one of 501 must be replaced by the compact form.
    """
    _plant_model(tmp_path, "m1", "Model")
    registry = _model_registry(tmp_path)
    empty = str(session_manager_module._model_profile_not_found("", registry))

    fits = session_manager_module._model_profile_not_found("z" * (500 - len(empty)), registry)
    over = session_manager_module._model_profile_not_found("z" * (501 - len(empty)), registry)

    assert len(str(fits)) == 500
    assert fits.short_message is None
    assert len(str(over)) == 501
    assert over.short_message is not None
    assert len(over.short_message) <= 500
    assert fits_message(str(fits))
    assert not fits_message(str(over))


def test_agent_profile_miss_keeps_the_full_sentence_when_it_fits(tmp_path: Path) -> None:
    """The ACP agent path shares the CLI sentence, so it needs no short form of its own.

    Both halves — the name that missed and the file that could not be read — fit in
    one message, so nothing is dropped for length.
    """
    broken = tmp_path / "broken.yaml"
    broken.write_text("name: [unclosed\n", encoding="utf-8")
    registry = AgentProfileRegistry()
    registry.load_user_profiles(tmp_path)
    registry.register(AgentProfile(name="Kept"))

    error = session_manager_module._agent_profile_not_found("broken", registry)

    assert error.short_message is None
    text = str(error)
    assert "Could not read these profile files" in text
    assert str(broken) in text
    # The long text keeps answering "which name did you mean".
    assert "Available profiles" in text


async def test_agent_profile_miss_wire_message_is_the_full_sentence(tmp_path: Path) -> None:
    """What the client reads is the whole sentence, list included; ``details`` repeats it."""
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
    assert "Available profiles" in message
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
    # Fits one message, so the wire carries the sentence whole and there is no short form.
    assert error.short_message is None
    text = str(error)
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
    # The directory diagnostic fits one message, so it needs no compact form.
    assert info.value.short_message is None
