# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the shared startup bootstrap helper."""

from __future__ import annotations

import dataclasses
import io
import os
import sys
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
import yaml

from chrys import __version__
from chrys.foundation.config.process_env import process_env_snapshot
from chrys.foundation.config.runtime_pointer import get_model_pointer
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.events.types import Warning as WarningEvent
from chrys.foundation.i18n import MessageRef
from chrys.orchestration import startup
from tests.support.symlinks import symlink_or_skip


def _isolate_startup(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """Stub out side-effecting collaborators so each test is hermetic."""
    import chrys.foundation.platform as platform_mod

    config_dir = tmp_path / "config"
    config_dir.mkdir(exist_ok=True)
    fake_platform = dataclasses.replace(platform_mod.get_platform(), config_dir=config_dir, data_dir=config_dir)
    monkeypatch.setattr("chrys.foundation.platform.get_platform", lambda: fake_platform)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(startup, "set_process_title", lambda title="chrys": None)
    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            monkeypatch.delenv(name)


def _claim_env_name(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """Restore ``name`` after any environment writes made by the code under test."""
    monkeypatch.setenv(name, "claimed")
    monkeypatch.delenv(name)


@pytest.mark.parametrize("saved", ["true", "false"])
def test_startup_skips_the_retired_process_folding_setting_and_leaves_a_symlinked_file_alone(
    monkeypatch: pytest.MonkeyPatch, tmp_path, saved: str
) -> None:
    from chrys.foundation.config.warnings import settings_warning_events

    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    path = tmp_path / "config" / "settings.yaml"
    # A first start records the existing one-time migrations, as on any machine that has run iCode.
    path.write_text("ui:\n  theme: nord\n", encoding="utf-8")
    startup.bootstrap_runtime()
    shared = tmp_path / "dotfiles" / "settings.yaml"
    shared.parent.mkdir()
    shared.write_text(
        path.read_text(encoding="utf-8") + f"ui.chat.fold_finished_turns: {saved}\nui.chat.typo: 1\n", encoding="utf-8"
    )
    original = shared.read_bytes()
    path.unlink()
    symlink_or_skip(path, shared)

    result = startup.bootstrap_runtime()

    unknown = [event for event in settings_warning_events(result.loaded) if event.code == "setting_unknown_keys"]
    assert len(unknown) == 1
    assert "ui.chat.typo" in unknown[0].message
    assert "fold_finished_turns" not in unknown[0].message
    # Nothing rewrites the document to drop the retired line, so the link survives.
    assert path.is_symlink()
    assert shared.read_bytes() == original


def test_set_process_title_delegates_to_setproctitle(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    monkeypatch.setitem(sys.modules, "setproctitle", SimpleNamespace(setproctitle=calls.append))

    startup.set_process_title("custom-chrys")

    assert calls == ["custom-chrys"]


def test_set_process_title_ignores_missing_support(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "setproctitle", None)

    startup.set_process_title("custom-chrys")


def test_set_process_title_ignores_platform_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail_setproctitle(_title: str) -> None:
        msg = "unsupported platform"
        raise RuntimeError(msg)

    monkeypatch.setitem(sys.modules, "setproctitle", SimpleNamespace(setproctitle=fail_setproctitle))

    startup.set_process_title("custom-chrys")


def test_bootstrap_runtime_sets_process_title_by_default(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    calls: list[str] = []
    monkeypatch.setattr(startup, "set_process_title", lambda title="chrys": calls.append(title))

    startup.bootstrap_runtime()

    assert calls == ["chrys"]


def test_bootstrap_runtime_returns_invalid_no_proxy_warning(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setenv("NO_PROXY", "[::1]")
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)

    bootstrap = startup.bootstrap_runtime()

    assert "NO_PROXY" not in os.environ
    assert len(bootstrap.warnings) == 1
    warning = bootstrap.warnings[0]
    assert isinstance(warning, WarningEvent)
    assert warning.code == "invalid_no_proxy"
    assert warning.message == (
        "NO_PROXY is invalid for httpx and was ignored ('[::1]'). Remove or fix this environment value."
    )
    assert isinstance(warning.display_message, MessageRef)
    assert warning.display_message.definition is startup._INVALID_NO_PROXY_ENV
    assert dict(warning.display_message.args) == {"var": "NO_PROXY", "value": "'[::1]'"}


def test_bootstrap_runtime_drops_a_proxy_address_httpx_cannot_use(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """A desktop's ``ALL_PROXY=socks://…`` is dropped with a warning; a usable proxy stays."""
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setenv("ALL_PROXY", "socks://127.0.0.1:7897/")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:7897/")
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)

    bootstrap = startup.bootstrap_runtime()

    assert "ALL_PROXY" not in os.environ
    assert os.environ["HTTPS_PROXY"] == "http://127.0.0.1:7897/"
    assert len(bootstrap.warnings) == 1
    warning = bootstrap.warnings[0]
    assert isinstance(warning, WarningEvent)
    assert warning.code == "invalid_proxy"
    assert warning.message == (
        "ALL_PROXY is not a proxy address iCode can use and was ignored ('socks://127.0.0.1:7897/'). "
        "Use an http://, https://, socks5:// or socks5h:// address, or remove this environment value."
    )
    assert isinstance(warning.display_message, MessageRef)
    assert warning.display_message.definition is startup._INVALID_PROXY_ENV
    assert dict(warning.display_message.args) == {
        "var": "ALL_PROXY",
        "app": "iCode",
        "value": "'socks://127.0.0.1:7897/'",
    }


def test_bootstrap_runtime_masks_proxy_credentials_in_the_warning(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setenv("ALL_PROXY", "socks://alice:s3cret@proxy.example:1080")
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)

    [warning] = startup.bootstrap_runtime().warnings

    assert "ALL_PROXY" not in os.environ
    assert isinstance(warning.display_message, MessageRef)
    assert dict(warning.display_message.args)["value"] == "'socks://***@proxy.example:1080'"
    assert "'socks://***@proxy.example:1080'" in warning.message
    assert "s3cret" not in warning.message
    assert "alice" not in warning.message


@pytest.mark.parametrize("bypass_proxy", [False, True])
async def test_model_client_builds_after_bootstrap_with_a_socks_env_proxy(
    monkeypatch: pytest.MonkeyPatch, tmp_path, bypass_proxy: bool
) -> None:
    """``ALL_PROXY=socks://…`` no longer stops the model client from being built, bypass or not."""
    import httpx

    from chrys.service.llm.clients import _build_profile_http_client
    from chrys.service.profiles.models.schema import ModelProfile

    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setenv("ALL_PROXY", "socks://127.0.0.1:7897")
    # Some proxy variable must outlive the scrub, or urllib falls back to the
    # macOS/Windows system proxy settings. Not ``*``: httpx would then build
    # no proxy at all and the test would pass without the scrub.
    monkeypatch.setenv("NO_PROXY", "localhost")
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    profile = ModelProfile(
        id="p",
        name="p",
        provider="anthropic",
        model_id="test-model",
        api_key="sk-test",
        base_url="https://provider.example",
        bypass_proxy=bypass_proxy,
    )

    startup.bootstrap_runtime()

    client = _build_profile_http_client(profile, httpx.Timeout(5.0))
    await client.aclose()


def test_bootstrap_runtime_returns_no_warnings_when_env_clean(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.warnings == []


def test_bootstrap_runtime_skips_patches_when_disabled(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    apply_calls: list[bool] = []
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: apply_calls.append(True))

    startup.bootstrap_runtime(apply_patches=False)

    assert apply_calls == []


def test_bootstrap_runtime_runs_patches_by_default(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    apply_calls: list[bool] = []
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: apply_calls.append(True))

    startup.bootstrap_runtime()

    assert apply_calls == [True]


def test_bootstrap_runtime_skips_telemetry_when_disabled(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    otel_calls: list[Any] = []
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", otel_calls.append)

    startup.bootstrap_runtime(setup_telemetry=False)

    assert otel_calls == []


def test_bootstrap_runtime_invokes_telemetry_by_default(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    otel_calls: list[Any] = []
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", otel_calls.append)

    bootstrap = startup.bootstrap_runtime()

    assert otel_calls == [bootstrap.settings]


def test_bootstrap_seeds_the_model_pointer_with_the_layered_origin(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.setenv("CHRYS_MODEL_PROFILE", "shell-model")

    startup.bootstrap_runtime()

    assert get_model_pointer() == ("shell-model", SettingOrigin(layer=Source.ENV))


def test_bootstrap_does_not_seed_an_absent_model_pointer(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE", raising=False)

    startup.bootstrap_runtime()

    assert "CHRYS_MODEL_PROFILE" not in os.environ
    assert get_model_pointer() == ("", None)


def test_bootstrap_renames_a_retired_theme_in_the_document(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_THEME", raising=False)
    document = tmp_path / "config" / "settings.yaml"
    document.write_text("ui:\n  theme: chrys-dark\n", encoding="utf-8")

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.theme == "chrys"
    assert bootstrap.loaded.source_for("ui.theme").layer is Source.USER
    assert yaml.safe_load(document.read_text(encoding="utf-8"))["ui"]["theme"] == "chrys"
    assert bootstrap.warnings == []


def test_bootstrap_draws_the_renamed_theme_even_when_the_document_cannot_be_rewritten(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    """The loader follows the rename by itself, so a rewrite that fails is not worth a warning."""
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_THEME", raising=False)
    document = tmp_path / "config" / "settings.yaml"
    document.write_text("ui:\n  theme: chrys-dark\n", encoding="utf-8")

    def explode(*, backup=None) -> None:
        raise TimeoutError("lock busy")

    monkeypatch.setattr("chrys.foundation.config.migrations.migrate_renamed_theme", explode)

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.theme == "chrys"
    assert bootstrap.warnings == []
    assert "chrys-dark" in document.read_text(encoding="utf-8")


_WORK = "0123456789abcdef0123456789abcdef"
_PERSONAL = "fedcba9876543210fedcba9876543210"


def _save_model_profiles(*profiles: tuple[str, str, str]) -> None:
    """Write (id, name, model) profiles where the app keeps them."""
    from chrys.service.profiles.models.schema import ModelProfile
    from chrys.service.profiles.models.serializer import save_profile

    for profile_id, name, model_id in profiles:
        save_profile(ModelProfile(id=profile_id, name=name, model_id=model_id, base_url="https://x.example/v1"))


@pytest.mark.parametrize(
    ("saved", "profiles", "moved"),
    [
        # The one profile that serves the model takes its place.
        ("glm-4.6", [(_WORK, "Work", "glm-4.6"), (_PERSONAL, "Personal", "gpt-5")], _WORK),
        # A value that already names a profile stays as written.
        ("Personal", [(_WORK, "Work", "glm-4.6"), (_PERSONAL, "Personal", "gpt-5")], "Personal"),
        (_WORK, [(_WORK, "Work", "glm-4.6")], _WORK),
        # Two profiles serve it, or none: the buddy follows the active profile.
        ("glm-4.6", [(_WORK, "Work", "glm-4.6"), (_PERSONAL, "Personal", "glm-4.6")], ""),
        ("gpt-gone", [(_WORK, "Work", "glm-4.6")], ""),
        ("glm-4.6", [], ""),
    ],
    ids=["one-profile-serves-it", "a-profile-name", "a-profile-id", "two-serve-it", "none-serves-it", "no-profiles"],
)
def test_bootstrap_moves_a_saved_buddy_model_to_a_model_profile(
    monkeypatch: pytest.MonkeyPatch, tmp_path, saved: str, profiles: list[tuple[str, str, str]], moved: str
) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE_BUDDY", raising=False)
    _save_model_profiles(*profiles)
    document = tmp_path / "config" / "settings.yaml"
    document.write_text(f"model:\n  role:\n    buddy_model_id: {saved}\n", encoding="utf-8")

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.buddy_model_profile == moved
    doc = yaml.safe_load(document.read_text(encoding="utf-8"))
    assert doc.get("model") == ({"role": {"buddy": moved}} if moved else None)
    assert bootstrap.warnings == []


def test_bootstrap_leaves_a_saved_buddy_model_while_a_profile_cannot_be_read(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    """The unreadable file may be the profile it belongs to: the move waits for a start that can tell."""
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE_BUDDY", raising=False)
    _save_model_profiles((_PERSONAL, "Personal", "gpt-5"))
    (tmp_path / "config" / "models" / "broken.yaml").write_text("id: [unclosed\n", encoding="utf-8")
    document = tmp_path / "config" / "settings.yaml"
    document.write_text("model:\n  role:\n    buddy_model_id: glm-4.6\n", encoding="utf-8")

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.buddy_model_profile == ""
    assert yaml.safe_load(document.read_text(encoding="utf-8"))["model"] == {"role": {"buddy_model_id": "glm-4.6"}}


def test_bootstrap_leaves_a_saved_buddy_model_while_the_profiles_directory_cannot_be_listed(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE_BUDDY", raising=False)
    (tmp_path / "config" / "models").write_text("not a directory\n", encoding="utf-8")
    document = tmp_path / "config" / "settings.yaml"
    document.write_text("model:\n  role:\n    buddy_model_id: glm-4.6\n", encoding="utf-8")

    startup.bootstrap_runtime()

    assert yaml.safe_load(document.read_text(encoding="utf-8"))["model"] == {"role": {"buddy_model_id": "glm-4.6"}}


def test_bootstrap_starts_when_the_buddy_model_cannot_be_moved(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """The buddy follows the active profile meanwhile, which is not worth a warning."""
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_MODEL_PROFILE_BUDDY", raising=False)
    document = tmp_path / "config" / "settings.yaml"
    document.write_text("model:\n  role:\n    buddy_model_id: glm-4.6\n", encoding="utf-8")

    def explode(_successor: object, *, backup=None) -> None:
        raise TimeoutError("lock busy")

    monkeypatch.setattr("chrys.foundation.config.migrations.migrate_buddy_model_profile", explode)

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.buddy_model_profile == ""
    assert bootstrap.warnings == []
    assert "buddy_model_id" in document.read_text(encoding="utf-8")


def test_bootstrap_migrates_the_notifications_file_before_loading(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """Legacy notification toggles move into ``settings.yaml`` and still take effect."""
    _quiet_bootstrap(monkeypatch, tmp_path)
    legacy = tmp_path / "config" / "notifications.yaml"
    legacy.write_text("enabled: false\nevents:\n  turn_complete: false\n", encoding="utf-8")

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.notifications_enabled is False
    assert bootstrap.settings.notifications_event_turn_complete is False
    assert bootstrap.loaded.source_for("notifications.enabled").layer is Source.USER
    assert not legacy.exists()
    assert (tmp_path / "config" / "notifications.yaml.migrated").is_file()
    doc = yaml.safe_load((tmp_path / "config" / "settings.yaml").read_text(encoding="utf-8"))
    assert doc["notifications"]["enabled"] is False


def test_bootstrap_runtime_configures_stdio_when_requested(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    stdio_calls: list[bool] = []
    monkeypatch.setattr(startup, "configure_utf8_stdio", lambda: stdio_calls.append(True))

    startup.bootstrap_runtime(configure_stdio=True)

    assert stdio_calls == [True]


def test_bootstrap_runtime_does_not_configure_stdio_by_default(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)
    stdio_calls: list[bool] = []
    monkeypatch.setattr(startup, "configure_utf8_stdio", lambda: stdio_calls.append(True))

    startup.bootstrap_runtime()

    assert stdio_calls == []


def test_configure_utf8_stdio_sets_env_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ("PYTHONUTF8", "PYTHONIOENCODING"):
        monkeypatch.setenv(key, "")
        monkeypatch.delenv(key)

    startup.configure_utf8_stdio()

    assert os.environ["PYTHONUTF8"] == "1"
    assert os.environ["PYTHONIOENCODING"] == "utf-8"


def test_configure_utf8_stdio_respects_explicit_user_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYTHONUTF8", "0")
    monkeypatch.setenv("PYTHONIOENCODING", "latin-1")

    startup.configure_utf8_stdio()

    assert os.environ["PYTHONUTF8"] == "0"
    assert os.environ["PYTHONIOENCODING"] == "latin-1"


def _quiet_bootstrap(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """Bootstrap with everything side-effecting stubbed out."""
    _isolate_startup(monkeypatch, tmp_path)
    monkeypatch.setattr("chrys.foundation.patches.apply_all", lambda: None)
    monkeypatch.setattr("chrys.foundation.observability.setup.setup_otel", lambda _settings: None)


def test_bootstrap_warns_while_raw_http_capture_is_on(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """A valid setting, in force, that writes prompts, model output, and custom credentials to disk until turned off.

    Never a coercion warning — nothing was rejected — so it has to be composed
    from what the process actually installed, or the one dangerous switch that
    persists across restarts is the one nothing ever mentions again.
    """
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.setenv("CHRYS_DEBUG_LLM_RAW_HTTP_LOG", "1")

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.loaded.warnings == ()
    codes = [warning.code for warning in bootstrap.warnings]
    assert codes == ["raw_http_capture_on"]
    message = bootstrap.warnings[0].message
    assert "CHRYS_DEBUG_LLM_RAW_HTTP_LOG" in message
    assert "URLs, custom headers, or request bodies" in message


def test_bootstrap_stays_quiet_while_raw_http_capture_is_off(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.delenv("CHRYS_DEBUG_LLM_RAW_HTTP_LOG", raising=False)

    assert startup.bootstrap_runtime().warnings == []


def test_bootstrap_settles_an_unusable_session_root_before_anything_reads_it(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """The settings a root hands on must describe where sessions really go."""
    from chrys.foundation.config.settings import resolve_session_root_dir

    _quiet_bootstrap(monkeypatch, tmp_path)
    blocked = tmp_path / "not-a-dir"
    blocked.write_text("", encoding="utf-8")
    monkeypatch.setenv("CHRYS_SESSION_ROOT_DIR", str(blocked))

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.settings.session_root_dir == ""
    assert [warning.key for warning in bootstrap.loaded.warnings] == ["storage.session_root_dir"]
    assert resolve_session_root_dir(tmp_path / "config") == tmp_path / "config"


def test_notification_import_failure_warns_that_previous_preferences_may_not_apply(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)

    def explode(*, backup=None) -> None:
        raise TimeoutError("lock busy")

    monkeypatch.setattr("chrys.foundation.config.migrations.migrate_notifications_v0", explode)
    (tmp_path / "config" / "notifications.yaml").write_text("enabled: false\n", encoding="utf-8")

    bootstrap = startup.bootstrap_runtime()

    (warning,) = [w for w in bootstrap.warnings if w.code == "notifications_migration_failed"]
    settings_path = tmp_path / "config" / "settings.yaml"
    assert warning.message == (
        f"Notification migration into {settings_path} failed (lock busy). It will retry on the next start. "
        "Until then, your previous notification preferences may not apply."
    )
    assert bootstrap.settings.notifications_enabled is True


def test_bootstrap_survives_a_settings_document_held_by_another_process(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    # A second Chrys must still start while the first is stalled inside the
    # document's lock: the read is on every entry point's startup path.
    from chrys.foundation.config import yaml_store
    from chrys.foundation.util.lock import FileLock

    _quiet_bootstrap(monkeypatch, tmp_path)

    # Real lock, real contention, real ``TimeoutError`` — only the ten-second
    # wait is shortened, at every point on the boot path that reaches for this
    # document, so the test costs milliseconds instead of stalling a worker for
    # three full production timeouts.
    def short_lock(path, *, timeout):
        return FileLock(path, timeout=min(timeout, 0.05))

    monkeypatch.setattr(yaml_store, "FileLock", short_lock)
    monkeypatch.delenv("CHRYS_THEME", raising=False)
    settings_path = tmp_path / "config" / "settings.yaml"
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text("schema_version: 1\nui:\n  theme: solar\n", encoding="utf-8")

    held = FileLock(yaml_store.lock_path_for(settings_path), timeout=0)
    held.acquire()
    try:
        bootstrap = startup.bootstrap_runtime()
    finally:
        held.release()

    # Started, and honest about it: the document was not read, so its value is
    # not in force and provenance does not claim it is.
    assert bootstrap.settings.theme != "solar"
    assert bootstrap.loaded.source_for("ui.theme").layer is Source.DEFAULT


@pytest.mark.parametrize("ledger", [None, "complete", {"pending_cleanup": True}])
def test_bootstrap_ignores_and_preserves_dotenv_files(monkeypatch, tmp_path, ledger) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    for name in ("CHRYS_THEME", "CHRYS_MODEL_PROFILE", "CHRYS_ACP_SUBAGENT_DEPTH", "STARTUP_DOTENV_KEY"):
        _claim_env_name(monkeypatch, name)
    monkeypatch.setenv("STARTUP_EXPORTED_KEY", "from-shell")
    config_dir = tmp_path / "config"
    document = {"ui": {"theme": "chrys-legacy"}, "migrations": {"notifications_v0": "complete"}}
    if ledger is not None:
        document["migrations"]["dotenv_v0"] = ledger
    settings_path = config_dir / "settings.yaml"
    settings_path.write_text(yaml.safe_dump(document), encoding="utf-8")
    original = (
        "CHRYS_THEME=solar\nCHRYS_MODEL_PROFILE=file-model\nCHRYS_ACP_SUBAGENT_DEPTH=3\n"
        "STARTUP_DOTENV_KEY=file-value\nSTARTUP_EXPORTED_KEY=file-value\nNO_PROXY=[::1]\n"
    )
    paths = (tmp_path / ".env", config_dir / ".env")
    for path in paths:
        path.write_text(original, encoding="utf-8")

    # A read-only scan can leave both the environment and the files unchanged.
    with (
        patch("io.open", wraps=io.open) as file_open,
        patch("builtins.open", file_open),
        patch("os.open", wraps=os.open) as fd_open,
    ):
        bootstrap = startup.bootstrap_runtime(workdir=tmp_path)

    opened = set()
    for args, kwargs in (*file_open.call_args_list, *fd_open.call_args_list):
        file = args[0] if args else kwargs.get("file", kwargs.get("path"))
        if isinstance(file, (str, bytes, os.PathLike)):
            opened.add(os.path.basename(os.fsdecode(file)))
    assert settings_path.name in opened
    assert ".env" not in opened

    assert bootstrap.warnings == []
    assert bootstrap.settings.theme == "chrys-legacy"
    assert bootstrap.loaded.source_for("ui.theme").layer is Source.USER
    assert bootstrap.settings.model_profile == ""
    assert "CHRYS_ACP_SUBAGENT_DEPTH" not in os.environ
    assert "STARTUP_DOTENV_KEY" not in os.environ
    assert os.environ["STARTUP_EXPORTED_KEY"] == "from-shell"
    assert yaml.safe_load(settings_path.read_text(encoding="utf-8")) == document
    for path in paths:
        assert path.read_text(encoding="utf-8") == original
        assert not path.with_name(".env.lock").exists()


def test_bootstrap_freezes_environment_for_subsequent_settings_loads(monkeypatch, tmp_path) -> None:
    from chrys.foundation.config.settings_store import load_settings

    _quiet_bootstrap(monkeypatch, tmp_path)
    monkeypatch.setenv("CHRYS_THEME", "chrys-legacy")
    startup.bootstrap_runtime()
    monkeypatch.setenv("CHRYS_THEME", "solar")

    snapshot = process_env_snapshot()
    assert snapshot is not None
    assert snapshot.values["CHRYS_THEME"] == "chrys-legacy"
    assert load_settings().settings.theme == "chrys-legacy"


def test_notification_retirement_failure_keeps_imported_settings(monkeypatch, tmp_path) -> None:
    from pathlib import Path

    _quiet_bootstrap(monkeypatch, tmp_path)
    legacy = tmp_path / "config" / "notifications.yaml"
    legacy.write_text("enabled: false\n", encoding="utf-8")
    original_replace = Path.replace

    def fail_retirement(path: Path, target: str | os.PathLike[str]) -> Path:
        if path == legacy:
            raise PermissionError("retirement blocked")
        return original_replace(path, target)

    monkeypatch.setattr(Path, "replace", fail_retirement)

    bootstrap = startup.bootstrap_runtime()

    (warning,) = [w for w in bootstrap.warnings if w.code == "notifications_migration_failed"]
    assert "retirement blocked" in warning.message
    assert bootstrap.settings.notifications_enabled is False
    assert bootstrap.loaded.source_for("notifications.enabled").layer is Source.USER
    document = yaml.safe_load((tmp_path / "config" / "settings.yaml").read_text(encoding="utf-8"))
    assert document["notifications"]["enabled"] is False
    assert document["migrations"]["notifications_v0"]["pending_cleanup"] is True
    assert legacy.read_text(encoding="utf-8") == "enabled: false\n"


def test_notification_migration_failure_does_not_skip_theme_rename(monkeypatch, tmp_path) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    settings_path = tmp_path / "config" / "settings.yaml"
    settings_path.write_text("ui:\n  theme: chrys-dark\n", encoding="utf-8")

    def fail_import(*, backup=None) -> None:
        raise TimeoutError("notification lock busy")

    monkeypatch.setattr("chrys.foundation.config.migrations.migrate_notifications_v0", fail_import)

    bootstrap = startup.bootstrap_runtime()

    assert [w.code for w in bootstrap.warnings] == ["notifications_migration_failed"]
    assert bootstrap.settings.theme == "chrys"
    assert yaml.safe_load(settings_path.read_text(encoding="utf-8"))["ui"]["theme"] == "chrys"


def test_corrupt_settings_without_legacy_notifications_does_not_warn_about_migration(monkeypatch, tmp_path) -> None:
    _quiet_bootstrap(monkeypatch, tmp_path)
    path = tmp_path / "config" / "settings.yaml"
    path.write_text("ui: [broken", encoding="utf-8")
    result = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
    from chrys.foundation.config.warnings import settings_warning_events
    from chrys.foundation.i18n import Localizer

    (warning,) = [
        event for event in settings_warning_events(result.loaded) if event.code == "settings_document_read_failed"
    ]
    assert warning.display_hint is not None
    rendered = Localizer("zh-Hans").render(warning.display_hint)
    assert str(path) in rendered and "第 1 行" in rendered
    assert result.loaded.document_error
    assert not any(warning.code == "notifications_migration_failed" for warning in result.warnings)
    assert path.read_text(encoding="utf-8") == "ui: [broken"


@pytest.mark.parametrize("migration", ["theme", "buddy", "notifications"])
def test_bootstrap_legacy_settings_migration_preserves_original_bytes(monkeypatch, tmp_path, migration):
    _quiet_bootstrap(monkeypatch, tmp_path)
    config = tmp_path / "config"
    document = config / "settings.yaml"
    legacy = {
        "theme": "ui: {theme: chrys-dark}",
        "buddy": "model: {role: {buddy_model_id: retired-model}}",
        "notifications": "ui: {theme: chrys}",
    }
    original = ("# 用户的设置\r\nmigrations: {notifications_v0: done}\r\n" + legacy[migration] + "\r\n").encode(
        "utf-8-sig"
    )
    document.write_bytes(original)
    if migration == "notifications":
        (config / "notifications.yaml").write_text("enabled: false\n", encoding="utf-8")

    bootstrap = startup.bootstrap_runtime()

    assert bootstrap.warnings == []
    updated = yaml.safe_load(document.read_bytes())
    if migration == "theme":
        assert updated["ui"]["theme"] == "chrys"
    elif migration == "buddy":
        assert "model" not in updated
    else:
        assert updated["notifications"]["enabled"] is False
    backup = config / "backups" / __version__ / document.name
    assert backup.is_file() and backup.read_bytes() == original


@pytest.mark.parametrize(
    "case",
    [
        "zero",
        "negative",
        "document_error",
        "user_rejected",
        "env_rejected",
        "root_rejected",
        "root_fallback",
        "root_moved",
        "mutations_not_a_mapping",
        "storage_not_a_mapping",
        "workdir_rejected",
        "normal",
    ],
)
def test_idle_mutation_cleanup_requires_trustworthy_user_settings(monkeypatch, tmp_path, case):
    from chrys.foundation.config.coercion import CoerceReason, invalid
    from chrys.foundation.config.process_settings import install_process_settings, process_settings
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.settings_store import LoadedSettings, SettingsWarning

    _isolate_startup(monkeypatch, tmp_path)
    root = tmp_path / "archive"
    (root / "sessions").mkdir(parents=True)
    settings = Settings(session_root_dir=str(root), mutation_snapshot_max_idle_days=37)
    loaded = LoadedSettings(settings=settings, provenance={})
    if case in {"zero", "negative"}:
        loaded = dataclasses.replace(
            loaded, settings=dataclasses.replace(settings, mutation_snapshot_max_idle_days=0 if case == "zero" else -1)
        )
    elif case == "document_error":
        loaded = dataclasses.replace(loaded, document_error=startup._CATALOG_LOAD_FAILED.bind(locale="test"))
    elif case.endswith("_not_a_mapping"):
        loaded = dataclasses.replace(loaded, unknown_keys=(case.removesuffix("_not_a_mapping"),))
    elif case in {"user_rejected", "env_rejected", "root_rejected", "workdir_rejected"}:
        layer = {"env_rejected": Source.ENV, "workdir_rejected": Source.WORKDIR}.get(case, Source.USER)
        key = "storage.session_root_dir" if case == "root_rejected" else "mutations.snapshot.max_idle_days"
        loaded = dataclasses.replace(
            loaded,
            warnings=(
                SettingsWarning(
                    key=key,
                    origin=SettingOrigin(layer, path=tmp_path / "settings.yaml" if layer is not Source.ENV else None),
                    outcome=invalid("bad", CoerceReason.EXPECTED_INT),
                ),
            ),
        )
    install_process_settings(loaded)
    if case == "root_fallback":
        # The configured root became unusable after bootstrap, so storage would fall back.
        (root / "sessions").rmdir()
        root.rmdir()
        root.write_text("blocked", encoding="utf-8")
    calls = []
    monkeypatch.setattr(
        "chrys.service.mutations.idle_cleanup.delete_idle_mutation_blobs",
        lambda *args, **_kwargs: calls.append(args),
    )

    # The directory the store opened; a root link pointed elsewhere since no longer leads to it.
    from chrys.foundation.platform.paths import dir_identity

    opened = (tmp_path / "before" if case == "root_moved" else root.resolve()) / "sessions"
    opened_identity = dir_identity(opened) or (0, 0)
    days = startup.trusted_idle_cleanup_days(loaded)
    if days > 0:
        startup._clean_up_idle_mutations(days, process_settings().session_root_dir, opened, opened_identity)

    assert calls == ([(root.resolve() / "sessions", 37)] if case in {"normal", "workdir_rejected"} else [])


def test_start_idle_mutation_cleanup_skips_thread_when_disabled_and_swallows_thread_start_error(monkeypatch, tmp_path):
    import threading
    from pathlib import Path

    from chrys.foundation.config.process_settings import install_process_settings
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.settings_store import LoadedSettings
    from chrys.foundation.platform.paths import dir_identity

    _isolate_startup(monkeypatch, tmp_path)
    started = []

    class _RecordingThread:
        def __init__(self, *, target, name, daemon):
            _ = target, daemon
            self.name = name

        def start(self):
            started.append(self.name)
            raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threading, "Thread", _RecordingThread)
    sessions_dir = tmp_path / "sessions"
    sessions_dir.mkdir()
    opened_identity = dir_identity(sessions_dir)
    assert opened_identity is not None

    # No synchronous stat()/lstat() may run on the foreground startup thread.
    def fail_stat(*_args, **_kwargs):
        raise AssertionError("start_idle_mutation_cleanup must not call stat() synchronously")

    disabled = LoadedSettings(settings=Settings(), provenance={})
    assert disabled.settings.mutation_snapshot_max_idle_days == 0
    install_process_settings(disabled)
    enabled = LoadedSettings(
        settings=Settings(mutation_snapshot_max_idle_days=30, session_root_dir=str(tmp_path)),
        provenance={},
    )
    with monkeypatch.context() as stat_guard:
        stat_guard.setattr(Path, "stat", fail_stat)
        stat_guard.setattr(os, "stat", fail_stat)
        stat_guard.setattr(os, "lstat", fail_stat)
        startup.start_idle_mutation_cleanup(disabled, sessions_dir, opened_identity=opened_identity)
        assert started == []

        install_process_settings(enabled)
        startup.start_idle_mutation_cleanup(enabled, sessions_dir, opened_identity=None)
        assert started == []

        startup.start_idle_mutation_cleanup(enabled, sessions_dir, opened_identity=opened_identity)
        assert started == ["icode-mutation-cleanup"]


def test_configured_sessions_dir_refuses_symlink_sessions_entry(tmp_path):
    from chrys.foundation.config.settings import configured_sessions_dir
    from tests.support.symlinks import symlink_or_skip

    archive = tmp_path / "archive"
    archive.mkdir()
    root = tmp_path / "root"
    root.mkdir()
    symlink_or_skip(root / "sessions", archive, target_is_directory=True)
    assert configured_sessions_dir(str(root)) is None


def test_configured_sessions_dir_refuses_junction_sessions_entry(tmp_path, monkeypatch):
    from pathlib import Path

    from chrys.foundation.config.settings import configured_sessions_dir

    root = tmp_path / "root"
    sessions = root / "sessions"
    sessions.mkdir(parents=True)
    monkeypatch.setattr(Path, "is_junction", lambda self: self == sessions)
    assert configured_sessions_dir(str(root)) is None


def test_clean_up_idle_mutations_does_not_create_missing_configured_root(monkeypatch, tmp_path, caplog):
    from chrys.foundation.platform.paths import dir_identity

    _isolate_startup(monkeypatch, tmp_path)
    missing_root = tmp_path / "unmounted-drive"
    opened = tmp_path / "opened" / "sessions"
    opened.mkdir(parents=True)
    opened_identity = dir_identity(opened)
    assert opened_identity is not None
    calls = []
    monkeypatch.setattr(
        "chrys.service.mutations.idle_cleanup.delete_idle_mutation_blobs",
        lambda *args, **_kwargs: calls.append(args),
    )

    startup._clean_up_idle_mutations(30, str(missing_root), opened, opened_identity)
    assert "Idle backup cleanup skipped because the configured sessions directory is unavailable." in caplog.text

    assert calls == []
    assert not missing_root.exists()


def test_clean_up_idle_mutations_skips_when_root_directory_is_replaced_in_place(monkeypatch, tmp_path):
    from chrys.foundation.config.process_settings import install_process_settings
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.settings_store import LoadedSettings
    from chrys.foundation.platform.paths import dir_identity
    from chrys.service.state.store import JsonFileStateStore

    _isolate_startup(monkeypatch, tmp_path)
    root = tmp_path / "root"
    opened = root / "sessions"
    store = JsonFileStateStore(opened)
    assert store.sessions_root_identity is not None
    loaded = LoadedSettings(
        settings=Settings(session_root_dir=str(root), mutation_snapshot_max_idle_days=30),
        provenance={},
    )
    install_process_settings(loaded)

    # Window 1: replace directory at the same path AFTER store init, BEFORE cleanup starts.
    opened.rename(root / "sessions-old")
    opened.mkdir()
    assert dir_identity(opened) != store.sessions_root_identity

    calls = []
    monkeypatch.setattr(
        "chrys.service.mutations.idle_cleanup.delete_idle_mutation_blobs",
        lambda *args, **_kwargs: calls.append(args),
    )

    startup._clean_up_idle_mutations(30, str(root), store.sessions_root, store.sessions_root_identity)
    assert calls == []


def test_bootstrap_preserves_dangling_settings_symlink_across_restarts(monkeypatch, tmp_path):
    from tests.support.symlinks import symlink_or_skip

    _isolate_startup(monkeypatch, tmp_path)
    settings_file = tmp_path / "config" / "settings.yaml"
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    offline_target = tmp_path / "offline-drive" / "settings.yaml"
    symlink_or_skip(settings_file, offline_target)

    # Boots 1 & 2 (offline): preserve the dangling symlink and keep cleanup disabled.
    for _ in range(2):
        bootstrap = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
        assert settings_file.is_symlink()
        assert not settings_file.exists()
        assert bootstrap.loaded.document_error is not None
        assert startup.trusted_idle_cleanup_days(bootstrap.loaded) == 0

    # Boot 3: with nothing to migrate, startup must leave the recovered link intact.
    offline_target.parent.mkdir(parents=True, exist_ok=True)
    offline_target.write_text("mutations:\n  snapshot:\n    max_idle_days: 90\n", encoding="utf-8")
    online = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
    assert settings_file.is_symlink() and settings_file.samefile(offline_target)
    assert online.loaded.document_error is None
    assert online.loaded.settings.mutation_snapshot_max_idle_days == 90
    assert startup.trusted_idle_cleanup_days(online.loaded) == 90

    # Boot 4: the next startup must see the edit made on the external drive.
    offline_target.write_text("mutations:\n  snapshot:\n    max_idle_days: 0\n", encoding="utf-8")
    disabled = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
    assert settings_file.is_symlink() and settings_file.samefile(offline_target)
    assert disabled.loaded.document_error is None
    assert disabled.loaded.settings.mutation_snapshot_max_idle_days == 0
    assert startup.trusted_idle_cleanup_days(disabled.loaded) == 0


def test_bootstrap_marks_dangling_config_dir_symlink_untrusted_with_online_sessions(monkeypatch, tmp_path):
    """If ~/.chrys itself is an offline symlink while CHRYS_SESSION_ROOT_DIR is online, cleanup stays off."""
    from tests.support.symlinks import symlink_or_skip

    _isolate_startup(monkeypatch, tmp_path)
    config_link = tmp_path / "config"
    if config_link.exists():
        config_link.rmdir()
    offline_config = tmp_path / "offline-drive" / "chrys"
    symlink_or_skip(config_link, offline_config, target_is_directory=True)
    online_root = tmp_path / "online-sessions-root"
    (online_root / "sessions").mkdir(parents=True)
    monkeypatch.setenv("CHRYS_SESSION_ROOT_DIR", str(online_root))
    monkeypatch.setenv("CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS", "30")

    bootstrap = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
    assert bootstrap.loaded.document_error is not None
    assert startup.trusted_idle_cleanup_days(bootstrap.loaded) == 0


def test_bootstrap_nested_non_mapping_mutations_snapshot_blocks_env_cleanup(monkeypatch, tmp_path):
    """``mutations: {snapshot: false}`` in user YAML must block env-enabled cleanup."""
    _isolate_startup(monkeypatch, tmp_path)
    settings_file = tmp_path / "config" / "settings.yaml"
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    settings_file.write_text("mutations:\n  snapshot: false\n", encoding="utf-8")
    monkeypatch.setenv("CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS", "30")

    bootstrap = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
    assert "mutations.snapshot" in bootstrap.loaded.unknown_keys
    assert startup.trusted_idle_cleanup_days(bootstrap.loaded) == 0


def test_bootstrap_invalid_user_yaml_leaf_blocks_env_cleanup(monkeypatch, tmp_path):
    """A corrupted user YAML leaf for max_idle_days or session_root_dir still blocks env cleanup."""
    _isolate_startup(monkeypatch, tmp_path)
    settings_file = tmp_path / "config" / "settings.yaml"
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    settings_file.write_text("mutations:\n  snapshot:\n    max_idle_days:\n      typo: 1\n", encoding="utf-8")
    monkeypatch.setenv("CHRYS_MUTATION_SNAPSHOT_MAX_IDLE_DAYS", "7")

    bootstrap = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
    assert any(w.key == "mutations.snapshot.max_idle_days" for w in bootstrap.loaded.warnings)
    assert startup.trusted_idle_cleanup_days(bootstrap.loaded) == 0


@pytest.mark.parametrize(
    "text",
    [
        "<<: {mutations: {snapshot: {max_idle_days: 0}}}\n<<: {mutations: {snapshot: {max_idle_days: 1}}}\n",
        "mutations: {snapshot: {<<: {max_idle_days: 0}, <<: {max_idle_days: 1}}}\n",
        "mutations:\n  snapshot:\n    max_idle_days: 0\n    max_idle_days: 1\n",
        "mutations: bad\nmutations:\n  snapshot:\n    max_idle_days: 1\n",
        "storage:\n  session_root_dir: ''\n  session_root_dir: ''\nmutations:\n  snapshot:\n    max_idle_days: 1\n",
    ],
)
def test_bootstrap_migrations_preserve_duplicate_cleanup_gate(monkeypatch, tmp_path, text):
    _isolate_startup(monkeypatch, tmp_path)
    path = tmp_path / "config" / "settings.yaml"
    path.write_text(text, encoding="utf-8")
    for _ in range(2):
        bootstrap = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
        assert startup.trusted_idle_cleanup_days(bootstrap.loaded) == 0
        assert any(
            w.rejected and w.key in {"mutations.snapshot.max_idle_days", "storage.session_root_dir"}
            for w in bootstrap.loaded.warnings
        )


@pytest.mark.parametrize("via_env", [False, True])
def test_idle_cleanup_refuses_relative_session_root_across_cwds(monkeypatch, tmp_path, via_env: bool):
    """A relative ``storage.session_root_dir`` must never authorize cleanup across working directories."""
    from chrys.foundation.config.settings import configured_sessions_dir
    from chrys.foundation.config.settings_store import resolve_cleanup_sessions_target
    from chrys.foundation.platform.paths import dir_identity

    _isolate_startup(monkeypatch, tmp_path)
    dir_a = tmp_path / "dir_a"
    dir_b = tmp_path / "dir_b"
    (dir_a / "sessions").mkdir(parents=True)
    (dir_b / "sessions").mkdir(parents=True)
    settings_file = tmp_path / "config" / "settings.yaml"
    settings_file.parent.mkdir(parents=True, exist_ok=True)
    if via_env:
        settings_file.write_text("mutations:\n  snapshot:\n    max_idle_days: 7\n", encoding="utf-8")
        monkeypatch.setenv("CHRYS_SESSION_ROOT_DIR", ".")
    else:
        monkeypatch.delenv("CHRYS_SESSION_ROOT_DIR", raising=False)
        settings_file.write_text(
            "storage:\n  session_root_dir: .\nmutations:\n  snapshot:\n    max_idle_days: 7\n",
            encoding="utf-8",
        )

    assert configured_sessions_dir(".") is None
    assert resolve_cleanup_sessions_target(".") == ""

    called: list[object] = []
    monkeypatch.setattr(
        "chrys.service.mutations.idle_cleanup.delete_idle_mutation_blobs",
        lambda path, days, **_kwargs: called.append(path) or 0,
    )

    for cwd in (dir_a, dir_b):
        monkeypatch.chdir(cwd)
        bootstrap = startup.bootstrap_runtime(apply_patches=False, setup_telemetry=False)
        assert startup.trusted_idle_cleanup_days(bootstrap.loaded) == 0
        sessions_dir = cwd / "sessions"
        ident = dir_identity(sessions_dir)
        assert ident is not None
        startup._clean_up_idle_mutations(7, ".", sessions_dir, ident)
    assert called == []
