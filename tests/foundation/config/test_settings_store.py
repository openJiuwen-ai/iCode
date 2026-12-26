# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the user file layers and :func:`persist`."""

from __future__ import annotations

import dataclasses
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

import chrys.foundation.platform as platform_mod
from chrys.foundation.config import settings_store
from chrys.foundation.config.coercion import CoerceReason, CoerceStatus
from chrys.foundation.config.process_env import freeze_process_env
from chrys.foundation.config.runtime_pointer import set_model_pointer
from chrys.foundation.config.settings import MAX_TRANSIENT_RETRIES_LIMIT, Settings
from chrys.foundation.config.settings_store import load_settings, persist
from chrys.foundation.config.spec import (
    Apply,
    InvalidPolicy,
    Kind,
    Risk,
    SettingOrigin,
    Source,
    WorkdirMerge,
    specs_by_field,
)
from chrys.foundation.config.user_settings import user_settings_path
from chrys.foundation.config.yaml_store import ConfigDocumentError
from chrys.foundation.models.workspace import path_identity
from chrys.foundation.text.images import MAX_IMAGE_BYTES
from tests.support.symlinks import symlink_or_skip


@pytest.fixture
def config_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    fake = dataclasses.replace(
        platform_mod.get_platform(),
        config_dir=tmp_path / "config",
        data_dir=tmp_path / "data",
    )
    monkeypatch.setattr(platform_mod, "get_platform", lambda: fake)
    return fake.config_dir


def _write_user_yaml(config_dir: Path, text: str) -> Path:
    config_dir.mkdir(parents=True, exist_ok=True)
    path = config_dir / "settings.yaml"
    path.write_text(text, encoding="utf-8")
    return path


def test_load_settings_records_the_directory_it_was_loaded_for(config_dir: Path, tmp_path: Path) -> None:
    """A load's own directory belongs to it whether or not the gate lets its layer be read."""
    freeze_process_env()
    workdir = tmp_path / "workspace"
    workdir.mkdir()

    assert load_settings().workdir_identity is None
    assert load_settings(workdir=workdir).workdir_identity == path_identity(workdir)
    _write_user_yaml(config_dir, "workdir:\n  config_enabled: true\n")
    assert load_settings(workdir=workdir).workdir_identity == path_identity(workdir)


@pytest.mark.parametrize(
    ("swaps", "read_from"),
    [
        pytest.param({"before_load": "second"}, "second", id="before-the-load"),
        pytest.param({"before_read": "second"}, "first", id="after-resolving-before-reading"),
        pytest.param({"after_read": "second"}, "first", id="after-reading"),
        pytest.param({"before_read": "second", "after_read": "first"}, "first", id="away-and-back"),
    ],
)
def test_settings_always_carry_the_identity_of_the_folder_they_were_read_from(
    config_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, swaps: dict[str, str], read_from: str
) -> None:
    """A link retargeted at any point of the load never pairs one folder's values with another's identity."""
    freeze_process_env()
    _write_user_yaml(config_dir, "workdir:\n  config_enabled: true\n")
    folders = {"first": tmp_path / "first", "second": tmp_path / "second"}
    for name, retries in (("first", 3), ("second", 5)):
        (folders[name] / ".chrys").mkdir(parents=True)
        (folders[name] / ".chrys" / "settings.yaml").write_text(f"llm:\n  retry:\n    max_transient: {retries}\n")
    link = tmp_path / "link"
    symlink_or_skip(link, folders["first"], target_is_directory=True)

    def point_link(moment: str) -> None:
        if moment in swaps:
            link.unlink()
            symlink_or_skip(link, folders[swaps[moment]], target_is_directory=True)

    read_file_layers = settings_store._read_file_layers

    def read_with_swaps(*args: Any, **kwargs: Any) -> Any:
        point_link("before_read")
        layers = read_file_layers(*args, **kwargs)
        point_link("after_read")
        return layers

    monkeypatch.setattr(settings_store, "_read_file_layers", read_with_swaps)
    point_link("before_load")
    loaded = load_settings(workdir=link)

    assert loaded.settings.max_transient_retries == {"first": 3, "second": 5}[read_from]
    assert loaded.workdir_identity == path_identity(folders[read_from])
    assert loaded.source_for("llm.retry.max_transient").path == link / ".chrys" / "settings.yaml"


def test_a_strict_reload_names_the_broken_folder_file_as_the_user_spelled_it(config_dir: Path, tmp_path: Path) -> None:
    freeze_process_env()
    _write_user_yaml(config_dir, "workdir:\n  config_enabled: true\n")
    folder = tmp_path / "folder"
    (folder / ".chrys").mkdir(parents=True)
    (folder / ".chrys" / "settings.yaml").write_text("llm: [broken\n")
    link = tmp_path / "link"
    symlink_or_skip(link, folder, target_is_directory=True)

    with pytest.raises(ConfigDocumentError) as raised:
        load_settings(workdir=link, manual_reload=True)

    assert str(link / ".chrys" / "settings.yaml") in str(raised.value)
    assert str(folder) not in str(raised.value)


@pytest.mark.skipif(sys.platform == "win32", reason="Windows folds '..' before walking the path")
def test_a_working_directory_that_cannot_be_walked_reads_no_folder_config(config_dir: Path, tmp_path: Path) -> None:
    """``missing/..`` names no folder, so lexical folding must not read the folder around it."""
    freeze_process_env()
    _write_user_yaml(config_dir, "workdir:\n  config_enabled: true\n")
    project = tmp_path / "project"
    (project / ".chrys").mkdir(parents=True)
    (project / ".chrys" / "settings.yaml").write_text("llm:\n  retry:\n    max_transient: 5\n")

    loaded = load_settings(workdir=project / "missing" / "..")

    assert loaded.source_for("llm.retry.max_transient").layer is not Source.WORKDIR
    assert loaded.settings.max_transient_retries == load_settings(env={}).settings.max_transient_retries


def test_search_ignore_setting_defaults_and_round_trips(config_dir: Path) -> None:
    key = "tools.search.respect_gitignore"
    freeze_process_env()
    assert load_settings(env={}).settings.search_respect_gitignore is True
    result = persist({key: False})
    assert result.written == {key: False}
    loaded = load_settings()
    assert loaded.settings.search_respect_gitignore is False
    assert loaded.source_for(key).layer is Source.USER
    assert yaml.safe_load(user_settings_path().read_text())["tools"]["search"]["respect_gitignore"] is False
    persist({key: True})
    assert load_settings().settings.search_respect_gitignore is True


def test_image_send_limit_defaults_to_the_compression_target_clamps_and_round_trips(config_dir: Path) -> None:
    key = "tools.image.send_limit_kb"
    freeze_process_env()
    assert load_settings(env={}).settings.image_send_limit_bytes() == MAX_IMAGE_BYTES
    assert load_settings(env={"CHRYS_IMAGE_SEND_LIMIT_KB": "8"}).settings.image_send_limit_kb == 32
    assert load_settings(env={"CHRYS_IMAGE_SEND_LIMIT_KB": "99999"}).settings.image_send_limit_kb == 3072
    persist({key: 128})
    loaded = load_settings()
    assert loaded.settings.image_send_limit_bytes() == 128 * 1024
    assert loaded.source_for(key).layer is Source.USER
    assert yaml.safe_load(user_settings_path().read_text())["tools"]["image"]["send_limit_kb"] == 128


def test_the_approval_dialog_waits_for_auto_review_by_default_and_round_trips(config_dir: Path) -> None:
    key = "ui.approval.defer_while_judging"
    entry = specs_by_field(Settings)["approval_defer_while_judging"]
    assert (entry.key, entry.apply, entry.kind) == (key, Apply.LIVE, Kind.BOOL)
    freeze_process_env()
    assert load_settings(env={}).settings.approval_defer_while_judging is True

    assert persist({key: False}).written == {key: False}

    loaded = load_settings()
    assert loaded.settings.approval_defer_while_judging is False
    assert loaded.source_for(key).layer is Source.USER
    assert yaml.safe_load(user_settings_path().read_text())["ui"]["approval"]["defer_while_judging"] is False


def test_prompt_shortcut_direct_send_defaults_off_and_round_trips(config_dir: Path) -> None:
    key = "ui.prompt_shortcuts.direct_send"
    entry = specs_by_field(Settings)["prompt_shortcuts_direct_send"]
    assert (entry.key, entry.apply, entry.kind) == (key, Apply.LIVE, Kind.BOOL)
    assert entry.workdir_merge is WorkdirMerge.DENY
    assert entry.risk is Risk.DANGEROUS
    assert entry.invalid_policy is InvalidPolicy.SAFE_DEFAULT
    freeze_process_env()
    assert load_settings(env={}).settings.prompt_shortcuts_direct_send is False

    assert persist({key: True}).written == {key: True}

    loaded = load_settings()
    assert loaded.settings.prompt_shortcuts_direct_send is True
    assert loaded.source_for(key).layer is Source.USER
    assert yaml.safe_load(user_settings_path().read_text())["ui"]["prompt_shortcuts"]["direct_send"] is True


def _write_user_env(config_dir: Path, text: str) -> Path:
    config_dir.mkdir(parents=True, exist_ok=True)
    path = config_dir / ".env"
    path.write_text(text, encoding="utf-8")
    return path


def test_git_write_preference_defaults_falls_through_and_rejects_workdir(
    config_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = "approval.allow_git_writes"
    assert load_settings(env={}).settings.approval_allow_git_writes is True
    monkeypatch.setenv("CHRYS_APPROVAL_ALLOW_GIT_WRITES", "invalid")
    freeze_process_env()
    persist({key: False, "workdir.config_enabled": True})
    assert load_settings().settings.approval_allow_git_writes is False
    project = tmp_path / "project"
    (project / ".chrys").mkdir(parents=True)
    (project / ".chrys" / "settings.yaml").write_text("approval:\n  allow_git_writes: true\n", encoding="utf-8")
    loaded = load_settings(workdir=project)
    assert loaded.settings.approval_allow_git_writes is False
    assert loaded.source_for(key).layer is Source.USER


def test_auto_review_defaults_and_persists(config_dir: Path) -> None:
    key = "approval.auto_review"
    freeze_process_env()
    assert load_settings(env={}).settings.approval_auto_review == "direct"
    assert persist({key: "formal"}).written == {key: "formal"}
    assert load_settings().settings.approval_auto_review == "formal"
    assert load_settings(env={"CHRYS_APPROVAL_AUTO_REVIEW": "invalid"}).settings.approval_auto_review == "direct"
    entry = specs_by_field(Settings)["approval_auto_review"]
    assert (entry.key, entry.apply, entry.kind, entry.choices) == (key, Apply.RELOAD, Kind.ENUM, ("direct", "formal"))


def _clear_theme(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CHRYS_THEME", raising=False)


# ── the user file layers ─────────────────────────────────────────────


def test_a_user_yaml_value_loads_with_the_file_as_its_origin(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_theme(monkeypatch)
    freeze_process_env()
    path = _write_user_yaml(config_dir, "ui:\n  theme: solar\n")

    loaded = load_settings()

    assert loaded.settings.theme == "solar"
    origin = loaded.source_for("ui.theme")
    assert origin.layer is Source.USER
    assert origin.path == path


def test_the_real_environment_outranks_user_settings(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHRYS_THEME", "from-shell")
    freeze_process_env()
    _write_user_yaml(config_dir, "ui:\n  theme: from-yaml\n")

    loaded = load_settings()

    assert loaded.settings.theme == "from-shell"
    assert loaded.source_for("ui.theme").layer is Source.ENV


def test_files_stay_unread_until_bootstrap_freezes_the_environment(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_theme(monkeypatch)
    _write_user_yaml(config_dir, "ui:\n  theme: poison\nstray: 1\n")

    loaded = load_settings()

    assert loaded.settings.theme != "poison"
    assert loaded.source_for("ui.theme").layer is Source.DEFAULT
    assert loaded.unknown_keys == ()


def test_an_injected_environment_turns_the_file_layers_off(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    freeze_process_env()
    _write_user_yaml(config_dir, "ui:\n  theme: poison\nstray: 1\n")

    loaded = load_settings(env={})

    assert loaded.source_for("ui.theme").layer is Source.DEFAULT
    assert loaded.unknown_keys == ()


def test_an_invalid_user_yaml_value_warns_and_names_the_file(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_theme(monkeypatch)
    freeze_process_env()
    path = _write_user_yaml(config_dir, "ui:\n  theme: 5\n")

    loaded = load_settings()

    assert loaded.source_for("ui.theme").layer is Source.DEFAULT
    warning = next(w for w in loaded.warnings if w.key == "ui.theme")
    assert warning.origin.layer is Source.USER
    assert warning.origin.path == path
    assert warning.outcome.status is CoerceStatus.INVALID
    assert warning.outcome.reason is CoerceReason.EXPECTED_TEXT


def test_unknown_keys_are_reported_and_survive_a_persist(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_theme(monkeypatch)
    freeze_process_env()
    path = _write_user_yaml(config_dir, "stray: 1\nui:\n  theem: typo\n")

    loaded = load_settings()
    assert loaded.unknown_keys == ("stray", "ui.theem")

    result = persist({"ui.theme": "solar"})
    assert result.ok

    doc = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert doc["stray"] == 1
    assert doc["ui"]["theem"] == "typo"
    assert doc["ui"]["theme"] == "solar"
    assert load_settings().unknown_keys == ("stray", "ui.theem")


def test_a_runtime_only_key_in_the_user_yaml_does_not_load(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    freeze_process_env()
    _write_user_yaml(config_dir, "model:\n  profile:\n    override: sneaky\n")

    loaded = load_settings()

    assert loaded.settings.model_profile_override == ""
    assert loaded.source_for("model.profile.override").layer is Source.DEFAULT
    # Known key, so it is not "unknown" either — just not loadable from files.
    assert loaded.unknown_keys == ()


def test_an_unparseable_user_yaml_loads_as_empty(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_theme(monkeypatch)
    freeze_process_env()
    _write_user_yaml(config_dir, "ui: [unclosed\n")

    loaded = load_settings()

    assert loaded.source_for("ui.theme").layer is Source.DEFAULT
    assert loaded.unknown_keys == ()


# ── persist ──────────────────────────────────────────────────────────


def test_persist_round_trips_through_the_loader(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_theme(monkeypatch)
    monkeypatch.delenv("CHRYS_SESSION_TITLE_AUTO", raising=False)
    freeze_process_env()

    result = persist({"ui.theme": "solar", "session.title.auto": False})

    assert result.ok
    assert result.written == {"ui.theme": "solar", "session.title.auto": False}
    loaded = load_settings()
    assert loaded.settings.theme == "solar"
    assert loaded.settings.session_title_auto is False
    assert loaded.source_for("session.title.auto").layer is Source.USER


def test_persist_normalizes_before_writing(config_dir: Path) -> None:
    result = persist({"approval.default_mode": "  AUTO  "})
    assert result.ok
    assert result.written == {"approval.default_mode": "auto"}


def test_persist_rejects_the_whole_batch_on_one_bad_value(config_dir: Path) -> None:
    result = persist({"ui.theme": "fine", "session.title.auto": "nonsense"})

    assert not result.ok
    assert result.written == {}
    assert set(result.rejected) == {"session.title.auto"}
    assert result.rejected["session.title.auto"].reason is CoerceReason.EXPECTED_BOOL
    assert not user_settings_path().exists()


def test_persist_stores_the_clamped_canonical(config_dir: Path) -> None:
    result = persist({"llm.retry.max_transient": 999})
    assert result.ok
    assert result.written == {"llm.retry.max_transient": MAX_TRANSIENT_RETRIES_LIMIT}


def test_persist_takes_the_unset_spellings_verbatim_except_for_enums(config_dir: Path) -> None:
    blank_text = persist({"model.profile.active": ""})
    assert blank_text.ok
    assert blank_text.written == {"model.profile.active": ""}

    blank_enum = persist({"approval.default_mode": ""})
    assert not blank_enum.ok
    assert blank_enum.rejected["approval.default_mode"].reason is CoerceReason.NOT_A_CHOICE


def test_persist_rejects_a_value_of_the_wrong_type_with_the_kind_it_expected(config_dir: Path) -> None:
    result = persist({"session.title.auto": None})
    assert not result.ok
    assert result.rejected["session.title.auto"].reason is CoerceReason.EXPECTED_BOOL


def test_persist_keeps_bypass(config_dir: Path) -> None:
    result = persist({"approval.default_mode": "bypass"})
    assert result.ok
    assert result.written == {"approval.default_mode": "bypass"}


def test_persist_refuses_unknown_and_runtime_only_keys(config_dir: Path) -> None:
    with pytest.raises(TypeError, match="Unknown settings keys"):
        persist({"no.such.key": 1})
    with pytest.raises(TypeError, match="Runtime-only"):
        persist({"model.profile.override": "x"})
    with pytest.raises(TypeError, match="Runtime-only"):
        persist({}, remove=("llm.retry.frontend_default",))
    assert not user_settings_path().exists()


def test_persist_remove_deletes_the_key_and_prunes_its_parents(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_theme(monkeypatch)
    freeze_process_env()
    persist({"ui.theme": "solar", "session.title.auto": False})

    result = persist({}, remove=("ui.theme",))
    assert result.ok

    doc = yaml.safe_load(user_settings_path().read_text(encoding="utf-8"))
    assert "ui" not in doc
    assert doc["session"] == {"title": {"auto": False}}
    assert load_settings().source_for("ui.theme").layer is Source.DEFAULT


def test_persist_of_nothing_writes_nothing(config_dir: Path) -> None:
    result = persist({})
    assert result.ok
    assert not user_settings_path().exists()


def test_a_cleared_optional_int_round_trips_through_the_document(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # ``None`` is the field's real value — "no timeout" — not a blank, and the
    # document is the only place it can be said now that the legacy env line is
    # migrated away. A load that read it back as silence would make the setting
    # unstorable: written, then ignored, then reported as the default.
    monkeypatch.delenv("CHRYS_ASK_USER_TIMEOUT_SECONDS", raising=False)
    freeze_process_env()

    result = persist({"tools.ask_user.timeout_seconds": None})

    assert result.ok
    doc = yaml.safe_load(user_settings_path().read_text(encoding="utf-8"))
    assert doc["tools"]["ask_user"]["timeout_seconds"] is None
    loaded = load_settings()
    assert loaded.settings.ask_user_timeout_seconds is None
    assert loaded.source_for("tools.ask_user.timeout_seconds").layer is Source.USER


def test_the_environment_layer_is_the_one_bootstrap_froze(config_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_theme(monkeypatch)
    _write_user_yaml(config_dir, "ui:\n  theme: from-yaml\n")
    freeze_process_env()
    monkeypatch.setenv("CHRYS_THEME", "written-after-bootstrap")

    loaded = load_settings()

    assert loaded.settings.theme == "from-yaml"
    assert loaded.source_for("ui.theme").layer is Source.USER


def test_the_model_pointer_is_still_read_live_after_bootstrap(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The one environment name that is not a bootstrap fact: activating a
    # profile writes it mid-session and the reload right behind it has to see
    # the new value, with the writer's own origin rather than ``ENV``.
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    freeze_process_env()
    set_model_pointer("activated-mid-session", origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))

    loaded = load_settings()

    assert loaded.settings.model_profile == "activated-mid-session"
    assert loaded.source_for("model.profile.active").layer is Source.PROCESS_RUNTIME


def test_approval_timeout_defaults_and_round_trips(config_dir: Path) -> None:
    key = "approval.timeout_seconds"
    entry = specs_by_field(Settings)["approval_timeout_seconds"]
    assert (entry.key, entry.apply, entry.kind) == (key, Apply.RESTART, Kind.INT)
    freeze_process_env()
    assert load_settings(env={}).settings.approval_timeout_seconds == 0
    assert persist({key: 45}).written == {key: 45}
    loaded = load_settings()
    assert loaded.settings.approval_timeout_seconds == 45
    assert loaded.source_for(key).layer is Source.USER
    assert load_settings(env={"CHRYS_APPROVAL_TIMEOUT_SECONDS": "90"}).settings.approval_timeout_seconds == 90


@pytest.mark.parametrize("raw, expected", [("-1", 0), ("bad", 0), ("1.5", 0)])
def test_approval_timeout_validates_seconds(raw: str, expected: int) -> None:
    loaded = load_settings(env={"CHRYS_APPROVAL_TIMEOUT_SECONDS": raw})
    assert loaded.settings.approval_timeout_seconds == expected
    assert loaded.warnings


@pytest.mark.parametrize("seconds", [0, 600])
def test_approval_timeout_preserves_explicit_zero_and_positive_values(config_dir: Path, seconds: int) -> None:
    freeze_process_env()
    assert persist({"approval.timeout_seconds": seconds}).written == {"approval.timeout_seconds": seconds}
    assert load_settings().settings.approval_timeout_seconds == seconds
    loaded = load_settings(env={"CHRYS_APPROVAL_TIMEOUT_SECONDS": str(seconds)})
    assert loaded.settings.approval_timeout_seconds == seconds
    assert not loaded.warnings


@pytest.mark.parametrize("yaml_theme", [None, "chrys-legacy"])
def test_settings_reload_ignores_legacy_files(config_dir, tmp_path, monkeypatch, yaml_theme) -> None:
    _clear_theme(monkeypatch)
    freeze_process_env()
    workdir = tmp_path / "workspace"
    workdir.mkdir()
    if yaml_theme is not None:
        _write_user_yaml(config_dir, f"ui:\n  theme: {yaml_theme}\n")
    user_env = _write_user_env(config_dir, "CHRYS_THEME=solar\n")
    workdir_env = workdir / ".env"
    workdir_env.write_text("CHRYS_THEME=solar\n", encoding="utf-8")

    for changed in ("solar", "midnight"):
        for path in (user_env, workdir_env):
            path.write_text(f"CHRYS_THEME={changed}\n", encoding="utf-8")
        loaded = load_settings(workdir=workdir)
        assert loaded.settings.theme == (yaml_theme or Settings().theme)
        assert loaded.source_for("ui.theme").layer is (Source.USER if yaml_theme else Source.DEFAULT)
        assert loaded.warnings == ()
        for path in (user_env, workdir_env):
            assert path.read_text(encoding="utf-8") == f"CHRYS_THEME={changed}\n"


@pytest.mark.parametrize(
    ("launch", "select", "file_default", "effective"),
    [
        ("cli", True, "Y", "Y"),
        ("env", True, "Y", "Y"),
        ("", False, "G", "P"),
    ],
)
def test_manual_reload_only_adopts_external_model_edits(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch, launch: str, select: bool, file_default: str, effective: str
) -> None:
    from chrys.foundation.config.runtime_pointer import MODEL_POINTER_KEY, get_model_pointer
    from chrys.foundation.config.settings_store import SettingsHandle
    from chrys.orchestration.startup import bootstrap_runtime
    from chrys.service.profiles.models.env_bridge import activate_model_profile, set_global_default_profile_id

    path = _write_user_yaml(config_dir, "model.profile.active: P\n")
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "")
    if launch == "env":
        monkeypatch.setenv("CHRYS_MODEL_PROFILE", "E")
    handle = SettingsHandle(bootstrap_runtime(apply_patches=False, setup_telemetry=False).loaded)
    if launch == "cli":
        set_model_pointer("X", origin=SettingOrigin(layer=Source.CLI))
    if select:
        activate_model_profile("Y")
    else:
        set_global_default_profile_id("G")
    assert load_settings(manual_reload=True).file_model == file_default
    assert load_settings(manual_reload=True).settings.model_profile == effective
    path.write_text("model.profile.active: B\n", encoding="utf-8")
    candidate = load_settings(manual_reload=True)
    assert candidate.model_edit is not None
    expected = {"cli": "X", "env": "E", "": "B"}[launch]
    assert candidate.settings.model_profile == expected
    handle.install(candidate)
    assert get_model_pointer()[0] == expected
    assert load_settings().settings.model_profile == expected
    assert load_settings(manual_reload=True).model_edit is None
    if not launch:
        path.unlink()
        handle.install(load_settings(manual_reload=True))
        assert not get_model_pointer()[0]
        assert not load_settings().settings.model_profile
        assert handle.loaded.source_for(MODEL_POINTER_KEY).layer is Source.DEFAULT


def test_bad_edit_keeps_last_document_across_readers_and_refuses_writes(config_dir: Path) -> None:
    from chrys.foundation.config.settings import persist_theme
    from chrys.foundation.config.yaml_store import ConfigDocumentError, backup_path_for
    from chrys.service.profiles.models.env_bridge import get_global_default_profile_id

    freeze_process_env()
    path = _write_user_yaml(config_dir, "tools.ask_user.timeout_seconds: 65\nmodel.profile.active: A\n")
    backup_path_for(path).write_text("tools.ask_user.timeout_seconds: 50\n", encoding="utf-8")
    assert load_settings().settings.ask_user_timeout_seconds == 65
    poison = b"tools: [broken: 70"
    path.write_bytes(poison)
    with pytest.raises(ConfigDocumentError, match="line 1"):
        load_settings(manual_reload=True)
    assert get_global_default_profile_id() == "A"
    loaded = load_settings(workdir=config_dir.parent)
    assert loaded.document_error
    assert loaded.settings.ask_user_timeout_seconds == 65
    assert isinstance(persist_theme("chrys"), ConfigDocumentError)
    assert path.read_bytes() == poison
    assert backup_path_for(path).read_text(encoding="utf-8") == "tools.ask_user.timeout_seconds: 50\n"


@pytest.mark.parametrize(
    "yaml_text",
    [
        "mutations:\n  snapshot:\n    max_idle_days: 0\n    max_idle_days: 1\n",
        "mutations: {snapshot: {<<: {max_idle_days: 0, max_idle_days: 1}}}\n",
        "mutations: bad\nmutations:\n  snapshot:\n    max_idle_days: 1\n",
        "mutations:\n  snapshot: bad\n  snapshot:\n    max_idle_days: 1\n",
        "storage:\n  session_root_dir: ''\n  session_root_dir: ''\nmutations:\n  snapshot:\n    max_idle_days: 1\n",
    ],
)
def test_duplicate_yaml_cleanup_keys_never_authorize_cleanup(config_dir: Path, yaml_text: str) -> None:
    from chrys.foundation.config.settings_store import trusted_idle_cleanup_days

    path = _write_user_yaml(config_dir, yaml_text)
    freeze_process_env()
    loaded = load_settings()
    assert trusted_idle_cleanup_days(loaded) == 0
    assert any(warning.outcome.reason is CoerceReason.DUPLICATE_YAML_KEY for warning in loaded.warnings)
    assert persist({"ui.theme": "nord"}).ok
    reloaded = load_settings()
    assert reloaded.settings.theme == "nord"
    assert trusted_idle_cleanup_days(reloaded) == 0
    assert any(warning.outcome.reason is CoerceReason.DUPLICATE_YAML_KEY for warning in reloaded.warnings)
    saved = path.read_bytes()
    assert not persist({"mutations.snapshot.max_idle_days": 7}).ok
    assert path.read_bytes() == saved


def test_switching_enabled_cleanup_root_requires_confirmation(config_dir: Path, tmp_path: Path) -> None:
    first = tmp_path / "first"
    second = tmp_path / "second"
    path = _write_user_yaml(
        config_dir, f"storage:\n  session_root_dir: {first}\nmutations:\n  snapshot:\n    max_idle_days: 30\n"
    )
    freeze_process_env()
    original = path.read_bytes()
    rejected = persist({"storage.session_root_dir": str(second)})
    assert not rejected.ok
    assert rejected.rejected["storage.session_root_dir"].reason is CoerceReason.IDLE_CLEANUP_CONFIRMATION_REQUIRED
    assert path.read_bytes() == original
    from chrys.foundation.config.settings_store import resolve_cleanup_sessions_target

    accepted = persist(
        {"storage.session_root_dir": str(second)},
        confirmed_idle_cleanup=(30, resolve_cleanup_sessions_target(str(second))),
    )
    assert accepted.ok


def test_unrelated_duplicate_yaml_keys_normalize_on_save(config_dir: Path) -> None:
    path = _write_user_yaml(config_dir, "ui:\n  theme: chrys\n  theme: nord\nzzz: 1\nzzz: 2\n")
    freeze_process_env()
    assert persist({"tools.ask_user.timeout_seconds": 50}).ok
    assert path.read_text(encoding="utf-8").count("theme:") == 1
    assert path.read_text(encoding="utf-8").count("zzz:") == 1


def test_yaml_cleanup_root_change_is_guarded_even_when_env_disables(
    config_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = _write_user_yaml(
        config_dir,
        f"mutations: {{snapshot: {{max_idle_days: 7}}}}\nstorage: {{session_root_dir: '{tmp_path / 'A'}'}}\n",
    )
    monkeypatch.setenv("CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS", "0")
    freeze_process_env()
    original = path.read_bytes()
    assert not persist({"storage.session_root_dir": str(tmp_path / "B")}).ok
    assert path.read_bytes() == original


@pytest.mark.parametrize("change_root_in_batch", [False, True])
def test_cleanup_confirmation_is_bound_to_directory(
    config_dir: Path,
    tmp_path: Path,
    change_root_in_batch: bool,
) -> None:
    first, second = str(tmp_path / "A"), str(tmp_path / "B")
    path = _write_user_yaml(config_dir, f"storage: {{session_root_dir: '{first}'}}\n")
    freeze_process_env()
    updates = {"mutations.snapshot.max_idle_days": 7}
    if change_root_in_batch:
        updates["storage.session_root_dir"] = second
    else:
        assert persist({"storage.session_root_dir": second}).ok
    original = path.read_bytes()
    assert not persist(updates, confirmed_idle_cleanup=(7, first)).ok
    assert path.read_bytes() == original


def test_explicit_disable_normalizes_duplicate_cleanup_key(config_dir: Path) -> None:
    _write_user_yaml(config_dir, "mutations: {snapshot: {max_idle_days: 0, max_idle_days: 1}}\n")
    freeze_process_env()
    assert persist({"mutations.snapshot.max_idle_days": 0}).ok
    assert load_settings().settings.mutation_snapshot_max_idle_days == 0


@pytest.mark.parametrize("override", ["", ", max_idle_days: 90"])
def test_legal_yaml_merge_overrides_keep_precedence(config_dir: Path, override: str) -> None:
    import yaml

    from chrys.foundation.config.settings_store import trusted_idle_cleanup_days

    text = "mutations: {snapshot: {<<: [{max_idle_days: 7}, {max_idle_days: 30}]" + override + "}}\n"
    expected = yaml.safe_load(text)["mutations"]["snapshot"]["max_idle_days"]
    _write_user_yaml(config_dir, text)
    freeze_process_env()
    loaded = load_settings()
    assert trusted_idle_cleanup_days(loaded) == expected
    assert not loaded.warnings


def test_cleanup_confirmation_allows_longer_retention_and_yaml_env_divergence(
    config_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.foundation.config.settings_store import resolve_cleanup_sessions_target

    first, second = str(tmp_path / "A"), str(tmp_path / "B")
    second_sessions = resolve_cleanup_sessions_target(second)
    _write_user_yaml(
        config_dir,
        f"mutations: {{snapshot: {{max_idle_days: 30}}}}\nstorage: {{session_root_dir: '{first}'}}\n",
    )
    monkeypatch.setenv("CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS", "7")
    freeze_process_env()
    assert persist({"storage.session_root_dir": second}, confirmed_idle_cleanup=(7, second_sessions)).ok
    assert persist({"mutations.snapshot.max_idle_days": 14}, confirmed_idle_cleanup=(7, second_sessions)).ok
    assert not persist({"mutations.snapshot.max_idle_days": 3}, confirmed_idle_cleanup=(7, second_sessions)).ok


def test_confirmed_sessions_target_does_not_authorize_nested_sessions_child(
    config_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.foundation.config.settings_store import resolve_cleanup_sessions_target

    monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
    archive = tmp_path / "archive"
    archive_sessions = archive / "sessions"
    archive_sessions.mkdir(parents=True)
    _write_user_yaml(config_dir, f"storage: {{session_root_dir: '{archive_sessions}'}}\n")
    freeze_process_env()
    # User confirmed /archive/sessions, NOT /archive/sessions/sessions.
    assert not persist(
        {"mutations.snapshot.max_idle_days": 7},
        confirmed_idle_cleanup=(7, resolve_cleanup_sessions_target(str(archive))),
    ).ok
    assert persist(
        {"mutations.snapshot.max_idle_days": 7},
        confirmed_idle_cleanup=(7, resolve_cleanup_sessions_target(str(archive_sessions))),
    ).ok


def test_retargeting_confirmed_path_via_symlink_does_not_authorize_new_target(
    config_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.foundation.config.settings_store import resolve_cleanup_sessions_target
    from tests.support.symlinks import symlink_or_skip

    monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
    root_a, root_b = tmp_path / "root-a", tmp_path / "root-b"
    (root_a / "sessions").mkdir(parents=True)
    (root_b / "sessions").mkdir(parents=True)
    confirmed_a = resolve_cleanup_sessions_target(str(root_a))
    # Retarget root_a/sessions -> root_b/sessions after user confirmed root_a/sessions.
    (root_a / "sessions").rmdir()
    symlink_or_skip(root_a / "sessions", root_b / "sessions", target_is_directory=True)
    _write_user_yaml(config_dir, f"storage: {{session_root_dir: '{root_b}'}}\n")
    freeze_process_env()
    assert not persist({"mutations.snapshot.max_idle_days": 7}, confirmed_idle_cleanup=(7, confirmed_a)).ok


def test_cleanup_confirmation_accepts_dual_yaml_and_env_roots(
    config_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from chrys.foundation.config.settings_store import resolve_cleanup_sessions_target

    root_a, root_b = tmp_path / "yaml-root", tmp_path / "env-root"
    root_a.mkdir()
    root_b.mkdir()
    _write_user_yaml(config_dir, f"storage: {{session_root_dir: '{root_a}'}}\n")
    monkeypatch.setenv("CHRYS_SESSION_ROOT_DIR", str(root_b))
    freeze_process_env()
    target_a = resolve_cleanup_sessions_target(str(root_a))
    target_b = resolve_cleanup_sessions_target(str(root_b))
    assert not persist({"mutations.snapshot.max_idle_days": 7}, confirmed_idle_cleanup=(7, target_a)).ok
    assert not persist({"mutations.snapshot.max_idle_days": 7}, confirmed_idle_cleanup=(7, target_b)).ok
    assert persist(
        {"mutations.snapshot.max_idle_days": 7},
        confirmed_idle_cleanup=((7, target_b), (7, target_a)),
    ).ok


@pytest.mark.parametrize(
    "yaml_text",
    [
        "storage: {}\nstorage: {}\nmutations: {snapshot: {max_idle_days: 0}}\n",
        "mutations: {snapshot: {max_idle_days: 0}}\nmutations: {snapshot: {max_idle_days: 0}}\n",
        "mutations: {snapshot: {max_idle_days: 0, max_idle_days: 0}}\n",
    ],
)
def test_disabled_duplicate_cleanup_policy_normalizes_on_unrelated_save(config_dir: Path, yaml_text: str) -> None:
    path = _write_user_yaml(config_dir, yaml_text)
    freeze_process_env()
    assert load_settings().settings.mutation_snapshot_max_idle_days == 0
    result = persist({"ui.theme": "nord"})
    assert result.ok
    assert result.written == {"ui.theme": "nord"}
    assert load_settings().settings.theme == "nord"
    text = path.read_text(encoding="utf-8")
    assert text.count("mutations:") == 1
    assert text.count("max_idle_days:") == 1
    assert text.count("storage:") <= 1


@pytest.mark.parametrize("prefix", ["", "mutations:\n  snapshot:\n"])
def test_repeated_merge_keys_disable_trusted_cleanup(config_dir: Path, prefix: str) -> None:
    from chrys.foundation.config.settings_store import trusted_idle_cleanup_days

    safe = "{mutations: {snapshot: {max_idle_days: 0}}}" if not prefix else "{max_idle_days: 0}"
    fast = "{mutations: {snapshot: {max_idle_days: 1}}}" if not prefix else "{max_idle_days: 1}"
    indent = "    " if prefix else ""
    path = _write_user_yaml(
        config_dir, f"safe: &safe {safe}\nfast: &fast {fast}\n{prefix}{indent}<<: *safe\n{indent}<<: *fast\n"
    )
    freeze_process_env()
    loaded = load_settings()
    assert trusted_idle_cleanup_days(loaded) == 0
    assert any(warning.rejected and warning.key == settings_store._IDLE_CLEANUP_KEY for warning in loaded.warnings)
    assert persist({"ui.theme": "nord"}).ok
    reloaded = load_settings()
    assert reloaded.settings.theme == "nord"
    assert trusted_idle_cleanup_days(reloaded) == 0
    assert path.read_text(encoding="utf-8").count("max_idle_days:") >= 2


def test_persist_replaces_settings_symlink_without_writing_external_target(config_dir: Path, tmp_path: Path) -> None:
    config_dir.mkdir()
    external = tmp_path / "external.yaml"
    original = b"ui: {theme: chrys}\n"
    external.write_bytes(original)
    path = config_dir / "settings.yaml"
    symlink_or_skip(path, external)
    freeze_process_env()
    assert persist({"ui.theme": "nord"}).ok
    assert not path.is_symlink()
    assert yaml.safe_load(path.read_text(encoding="utf-8")) == {"schema_version": 1, "ui": {"theme": "nord"}}
    assert external.read_bytes() == original


@pytest.mark.parametrize("shadowed", [False, True])
def test_invalid_idle_cleanup_yaml_is_reported_once(
    config_dir: Path, monkeypatch: pytest.MonkeyPatch, shadowed: bool
) -> None:
    if shadowed:
        monkeypatch.setenv("CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS", "7")
        monkeypatch.setenv("CHRYS_SESSION_ROOT_DIR", str(config_dir))
    _write_user_yaml(
        config_dir, "mutations: {snapshot: {max_idle_days: invalid}}\nstorage: {session_root_dir: [invalid]}\n"
    )
    freeze_process_env()
    warnings = [warning for warning in load_settings().warnings if warning.origin.layer is Source.USER]
    assert [(warning.key, warning.outcome.reason) for warning in warnings] == [
        ("mutations.snapshot.max_idle_days", CoerceReason.EXPECTED_INT),
        ("storage.session_root_dir", CoerceReason.EXPECTED_TEXT),
    ]


def test_auto_learning_interval_loads_from_user_settings_and_environment(config_dir: Path) -> None:
    key = "approval.baseline_learning_interval_replies"
    freeze_process_env()
    assert load_settings(env={}).settings.approval_baseline_learning_interval_replies == 0
    assert persist({key: 3}).written == {key: 3}
    assert persist({"approval.timeout_seconds": 60}).written == {"approval.timeout_seconds": 60}
    assert load_settings().settings.approval_baseline_learning_interval_replies == 3
    assert (
        load_settings(
            env={"CHRYS_APPROVAL_BASELINE_LEARNING_INTERVAL_REPLIES": "1"}
        ).settings.approval_baseline_learning_interval_replies
        == 1
    )
