# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The one place settings are assembled from their sources.

``Settings`` is a plain value object; this module is what turns the layered
sources into one: the user document, the process
environment as it stood before bootstrap, the working directory trust domain under the
caller's ``workdir``, and the pins a frontend passes in.

The load runs in two phases. Phase one reads every file whole and audits the
working directory layers completely — policy filter, per-key coercion, tighten/loosen
verdicts — whether or not anything above will shadow them, because a rejected
working directory value must warn even when it would have lost anyway. Phase two picks
each key's winner from the highest layer down; it is the only phase
``InvalidPolicy.SAFE_DEFAULT`` terminates. The non-working directory layers keep their
established warning scope (a layer below the winner stays unexamined), so
effective values and existing warnings are unchanged by the split.

Callers get three things back and are expected to keep all of them: the
settings, where each value came from, and what was rejected on the way. A
caller that only wants the settings can say so with ``.settings``, but it
cannot pretend the other two do not exist — that is how the panel ends up
unable to explain why the value a user just typed has no effect.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final

from chrys.foundation.config.coercion import Coerced, CoerceReason, CoerceStatus, invalid
from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.errors import (
    IDLE_CLEANUP_SAVE_REJECTED,
    INVALID_SETTING,
    MODEL_ID_EXPECTED,
    ConfigValueError,
)
from chrys.foundation.config.process_env import process_env_snapshot
from chrys.foundation.config.runtime_pointer import (
    MODEL_POINTER_ENV,
    MODEL_POINTER_KEY,
    ModelFileChange,
    SessionDefaultModel,
    check_model_selection_revision,
    external_model_edit,
    get_model_pointer,
    model_selection_revision,
    remember_file_model,
    session_model_decision,
)
from chrys.foundation.config.settings import DEFAULT_MAX_TRANSIENT_RETRIES, Settings, absolute_session_root
from chrys.foundation.config.spec import (
    FILE_SOURCES,
    Apply,
    InvalidPolicy,
    Kind,
    SettingOrigin,
    SettingSpec,
    Source,
    WorkdirMerge,
    field_names_by_key,
    kind_accepts,
    specs_by_field,
)
from chrys.foundation.config.user_settings import (
    apply_settings_patch,
    flatten_user_doc,
    settings_edit,
    user_settings_path,
)
from chrys.foundation.config.yaml_store import (
    LOCK_TIMEOUT_SECONDS,
    YamlPreview,
    project_yaml_write,
    read_yaml_doc_readonly,
    read_yaml_document,
    update_yaml_doc,
)
from chrys.foundation.i18n import DisplayPath, DisplaySequence, MessageRef
from chrys.foundation.models.workspace import path_identity
from chrys.foundation.platform.runtime_paths import is_same_entry
from chrys.foundation.sandbox.selection import SANDBOX_KEYS, SandboxBackend, SandboxSelection, select_backend

logger = logging.getLogger(__name__)

DEFAULT_EVAL_CONTEXT = EvalContext(frontend_default_max_transient_retries=DEFAULT_MAX_TRANSIENT_RETRIES)
"""Interactive-frontend policy. ``chrys run`` passes its own (15)."""

_FRONTEND_DEFAULT_FIELD = "frontend_default_max_transient_retries"


_EMPTY_MAP: Final[Mapping[str, Any]] = MappingProxyType({})

_FIELD_NAMES: Final = field_names_by_key(Settings)
_LIVE_FIELDS: Final[Mapping[str, str]] = MappingProxyType(
    {entry.key: name for name, entry in specs_by_field(Settings).items() if entry.apply is Apply.LIVE}
)
"""Dotted key → ``Settings`` field for the tier a frontend puts in force itself, as a live choice."""


def is_user_setting_overridden(origin: SettingOrigin) -> bool:
    """A user document edit cannot supersede environment or project values."""
    return origin.layer in (Source.WORKDIR, Source.ENV)


@dataclass(frozen=True, slots=True)
class SettingsWarning:
    """One value a layer offered and the loader refused, or had to clamp."""

    key: str
    origin: SettingOrigin
    outcome: Coerced
    """The verdict itself, carried whole.

    Copying ``raw``/``reason``/``limit`` out field by field is how the two
    representations start disagreeing — a clamp reports both the bound it hit
    and the value it landed on, and only one of those is ``outcome.value``.
    """

    @property
    def rejected(self) -> bool:
        """Whether the value was dropped entirely rather than adjusted."""
        return self.outcome.status is CoerceStatus.INVALID


@dataclass(frozen=True, slots=True)
class DormantWorkdirConfig:
    """Working directory-layer configuration found on disk while the gate was off.

    Reported as a whole file rather than key by key: the user's decision here
    is a single one — enable ``workdir.config_enabled`` or leave it — and a
    warning per key would say the same thing as many times as the repository
    has opinions.
    """

    path: Path
    keys: tuple[str, ...]
    """The dotted keys that would be considered if the layer were enabled."""


@dataclass(frozen=True, slots=True)
class DormantWorkdirSource:
    """Working directory hooks or skills found on disk while their own setting was off."""

    key: str
    """The setting that loads them: ``workdir.hooks_enabled`` or ``workdir.skills_enabled``."""

    path: Path


@dataclass(frozen=True, slots=True)
class LoadedSettings:
    """Settings plus the two things a caller must not silently drop."""

    settings: Settings
    provenance: Mapping[str, SettingOrigin]
    workdir_identity: tuple[int, int] | str | None = None
    """The directory this load belongs to, by identity, or ``None`` when it serves none.

    Recorded whatever ``workdir.config_enabled`` says: *which* directory a load
    was made for decides whether its layer is read at all, so a rebuild for a
    different directory has to reload rather than keep this one. ``None`` means
    there is nothing to check against — a load made without a directory, or one
    a caller assembled by hand.
    """
    warnings: tuple[SettingsWarning, ...] = ()
    sealed_keys: frozenset[str] = frozenset()
    """Keys forced to their built-in default by :attr:`InvalidPolicy.SAFE_DEFAULT`.

    A sealed key is the one case where a value the user can see in their own
    ``settings.yaml`` is deliberately not in effect, so the panel has to be able
    to say why instead of showing a saved value that does nothing.
    """

    unknown_keys: tuple[str, ...] = ()
    """Dotted keys the user document holds that no field declares.

    Reported once, not dropped: the keys survive every write untouched (a
    patch never rewrites what it did not name), so a downgrade to the version
    that understood them loses nothing — but silence here would leave a typo'd
    key looking configured forever.
    """

    trust_conflicts: tuple[str, ...] = ()
    """Trust switches disabled because the saved legacy and current keys disagree."""

    dormant_workdir: tuple[DormantWorkdirConfig, ...] = ()
    """Working directory configuration discovered while ``workdir.config_enabled`` is off.

    Carried rather than dropped for the same reason warnings are: a repository
    shipped configuration, the user never authorised it, and silence would
    leave them believing it is in force. The caller says so once per file.
    """

    dormant_workdir_sources: tuple[DormantWorkdirSource, ...] = ()
    """Working directory hooks and skills discovered while their setting is off, reported the same way."""

    file_values: Mapping[str, Any] = field(default_factory=dict)
    """Typed values requested on disk, keyed by field name for manual reload reporting."""
    file_model: str = ""
    document_error: MessageRef | None = None
    model_edit: ModelFileChange | None = None
    manual_model_revision: int | None = None
    session_scoped_model: bool = False
    """This load's model decision belongs to its session: installing it records it there, not in the pointer."""
    session_default_model: SessionDefaultModel | None = None
    """The default this session settled on, which outranks the process pointer on every load of the session."""
    confirmed_overrides: Mapping[str, int] = field(default_factory=dict)
    """Live choices known to be on disk before this load read the files (field name → override version).

    Set only on a manual reload's candidate. These are the choices the load may
    have overtaken: see :meth:`SettingsHandle.confirmed_overrides`.
    """

    inherited_sandbox_selection: SandboxSelection | None = None
    """The parent window's startup choice, only on loads where it masks the selector."""

    requested_sandbox_selection: SandboxSelection | None = None
    """The effective request before a fork snapshot masks it, or None if no selector was specified."""

    sandbox_next_start: Mapping[str, tuple[Any, SettingOrigin]] = field(default_factory=dict)
    """Selector values and sources before restart routing holds the running backend."""

    sandbox_next_invalid: bool = False
    """The saved selectors are invalid even if restart routing kept a usable running selection."""

    sandbox_write_revision: int | None = None
    """Writes confirmed before this reload read the files. Unset on snapshots outside the reload path."""

    @property
    def sandbox_needs_repair(self) -> bool:
        """Whether the settings panel needs a repair even if Off is already in force."""
        if self.sandbox_next_start:
            if self.sandbox_next_invalid:
                return True
        elif not self.sealed_keys.isdisjoint(SANDBOX_KEYS):
            return True
        # The legacy switch falls through on invalid input instead of sealing.
        # Don't hide a valid selection that won at another layer.
        return any(
            warning.key == "sandbox.files.enabled" and warning.origin.layer is Source.USER and warning.rejected
            for warning in self.warnings
        ) and all(self.next_source_for(key).layer is Source.DEFAULT for key in SANDBOX_KEYS)

    def value_for(self, key: str) -> Any:
        """Effective value in this snapshot, excluding deferred next-start choices."""
        return vars(self.settings)[_FIELD_NAMES[key]]

    def next_source_for(self, key: str) -> SettingOrigin:
        """Source of a saved choice in the settings panel, including a deferred switch."""
        if key in self.sandbox_next_start:
            return self.sandbox_next_start[key][1]
        return self.controlling_source_for(key)

    def overlay(self, layer: Source, **values: Any) -> LoadedSettings:
        """Return a copy carrying *values*, credited to *layer*.

        The only sanctioned way to change settings after a load. A bare
        ``dataclasses.replace`` on ``.settings`` — which is what every runtime
        override did — leaves provenance describing the value the field used to
        hold, and provenance that is right only some of the time is worse for
        the panel than none: it would offer to remove an override the user never
        set, and hide the one they did.

        Values are checked exactly as pins are, for the same reason: they arrive
        already typed, from our own code, and never meet a coercer otherwise.

        Only the layers without a file can be spelled this way. A file layer's
        origin must name the file it came from, which a caller holding one value
        does not know.
        """
        if layer in FILE_SOURCES:
            msg = f"{layer.name} values come from a file, so they cannot be overlaid"
            raise ValueError(msg)
        specs = specs_by_field(Settings)
        unknown = sorted(set(values) - set(specs))
        if unknown:
            msg = f"Unknown settings fields: {', '.join(unknown)}"
            raise TypeError(msg)
        origin = SettingOrigin(layer=layer)
        canonical = {name: _pinned(specs[name], value).value for name, value in values.items()}
        overlaid = {specs[name].key for name in canonical}
        return replace(
            self,
            settings=replace(self.settings, **canonical),
            provenance={**self.provenance, **dict.fromkeys(overlaid, origin)},
            # A sealed key is one nothing was allowed to write, so a key that
            # has just been written is no longer one. Leaving it in would have
            # the panel explain a built-in default that is not what is in use.
            sealed_keys=self.sealed_keys - overlaid,
        )

    def sealing_warning(self, key: str) -> SettingsWarning | None:
        """The rejection that forced this setting to its built-in default."""
        if key in self.sealed_keys:
            return next(
                (warning for warning in reversed(self.warnings) if warning.key == key and warning.rejected), None
            )
        return None

    def controlling_source_for(self, key: str) -> SettingOrigin:
        """The layer a file edit must supersede, including the source of an invalid value."""
        warning = self.sealing_warning(key)
        return warning.origin if warning is not None else self.source_for(key)

    def source_for(self, key: str) -> SettingOrigin:
        """Where *key*'s effective value came from, including which file.

        Scoped to this instance on purpose: with per-session working directory and
        model pins, a process-global ``effective_source(key)`` could not answer
        honestly for more than one session at a time.
        """
        return self.provenance.get(key, SettingOrigin(layer=Source.DEFAULT))


@dataclass(frozen=True, slots=True, kw_only=True)
class PreparedSettings:
    """A layered load, the session's own selection over it, and the effective value computed from both."""

    base: LoadedSettings
    effective: LoadedSettings
    session: Mapping[str, Any] = field(default_factory=dict)
    """The ``Source.SESSION`` values ``effective`` carries over ``base``: the session's own choices."""
    runtime_revision: int = 0
    """Which live choices ``effective`` was composed with (``SettingsHandle``'s count of them)."""
    released: Mapping[str, int] = field(default_factory=dict)
    """Live choices ``effective`` leaves out because the file moved past them (field name → override version)."""


class SettingsHandle:
    """The one settings value that everything sharing a session points at.

    :class:`LoadedSettings` is replaced whole rather than written into, which
    keeps a single holder honest and lets two holders drift: the TUI and the
    engine start from the same load, and a live write rebinds one of them. The
    holders share this instead, so a change is installed once and everyone
    reading through it sees the same value, the same provenance and the same
    seals — the three that only mean something together.

    It is the mutable half of the split. ``LoadedSettings`` stays immutable so
    a caller can hold one across a rebuild and know it did not move underneath
    them; this names the place where moving is the point.

    Three parts, composed in this order: the layered load (``base``), the
    session's own choices (``Source.SESSION``: the model a session runs on
    when it is not the default), and live choices (``Source.RUNTIME``). The two
    upper parts are kept apart from the load so that reloading and rolling back
    — both of which replace the whole layered value — need not know about them,
    and so that a session's own choice can end without a reload.

    Per session, never process-global. ACP runs many sessions in one process
    with their own working directory and model pins, so a shared cell above the
    session is a cell where one session's pin becomes another's.
    """

    __slots__ = (
        "_base",
        "_confirmed",
        "_effective",
        "_on_change",
        "_runtime",
        "_runtime_revision",
        "_runtime_versions",
        "_sandbox_write_revision",
        "_session",
    )

    def __init__(
        self, loaded: LoadedSettings, *, on_change: Callable[[Settings, Settings], None] | None = None
    ) -> None:
        self._on_change = on_change
        self._base = loaded
        self._session: dict[str, Any] = {}
        self._runtime: dict[str, Any] = {}
        self._runtime_revision = 0
        self._sandbox_write_revision = loaded.sandbox_write_revision or 0
        self._runtime_versions: dict[str, int] = {}
        self._confirmed: dict[str, int] = {}
        self._effective = loaded

    @property
    def loaded(self) -> LoadedSettings:
        """Current settings together with where each value came from."""
        return self._effective

    @property
    def settings(self) -> Settings:
        """Current values, for the readers that have no use for provenance."""
        return self._effective.settings

    @property
    def base(self) -> LoadedSettings:
        """The layered load alone: what a re-load is compared against and a rebuild on the current settings stages.

        Never :attr:`loaded` for those: installing an effective value as the
        next load would fold the session's own choices into it, where ending
        them could no longer take them back out.
        """
        return self._base

    @property
    def session_values(self) -> dict[str, Any]:
        """The session's own choices (a copy), as ``Settings`` field names."""
        return dict(self._session)

    @property
    def session_model(self) -> str:
        """The model profile the session chose for itself; empty when it runs on the default."""
        return str(self._session.get("model_profile", ""))

    def install(self, loaded: LoadedSettings) -> None:
        """Replace the layered load. The session's own and live choices stay on top of the new one.

        A reload re-reads the files and the environment, which is every layer
        *except* the one a live choice lives in — ``Source.RUNTIME`` is defined
        as the layer nothing loads from. Dropping those values here would undo
        the user's theme the next time anything triggered a reload, and the TUI
        would not even follow it back: Textual keeps showing the theme that was
        chosen, so the settings would simply stop describing the screen.

        A failed save is reported to the user. Until the next launch this
        overlay still describes the choice the screen is showing.
        """
        self.install_prepared(self.prepare(loaded))

    def prepare(self, loaded: LoadedSettings, *, session: Mapping[str, Any] | None = None) -> PreparedSettings:
        """Compute *loaded* with the session's own choices (*session*, else the current ones) and live choices on top.

        Changes nothing installed: a rebuild is configured from the result and
        its commit installs it.
        """
        values = dict(self._session if session is None else session)
        released = self._overtaken_by(loaded)
        return PreparedSettings(
            base=loaded,
            effective=self._compose(loaded, values, without=released),
            session=values,
            runtime_revision=self._runtime_revision,
            released=released,
        )

    def check_prepared(self, prepared: PreparedSettings) -> None:
        """Raise now what :meth:`install_prepared` would raise, so a commit made after this cannot be stranded."""
        base = prepared.base
        if base.session_scoped_model and base.source_for(MODEL_POINTER_KEY).layer is Source.SESSION:
            return
        if base.manual_model_revision is None:
            if base.session_scoped_model:
                raise ValueError("A session model reload requires its selection revision.")
            return
        if base.model_edit is None:
            check_model_selection_revision(base.manual_model_revision)
        else:
            base.model_edit.check()

    def install_prepared(self, prepared: PreparedSettings) -> None:
        """Install values whose overlays have already succeeded, with the session's own choices they carry.

        A live choice made while a rebuild ran (after :meth:`prepare`) is not
        lost when the rebuild commits: the effective value is composed again
        with it, from values that were checked when they were chosen. Otherwise
        nothing is recomputed — a commit installs what was prepared.

        The live choices the file moved past end here, with the load that shows
        it, unless the user chose again since the file was read.
        """
        if prepared.base.session_scoped_model:
            base = prepared.base
            self.check_prepared(prepared)
            origin = base.source_for(MODEL_POINTER_KEY)
            # A caller's pin says nothing about the default. Only a decision
            # about that default consumes the revision checked above.
            settled = base.session_default_model
            if origin.layer is not Source.SESSION and base.manual_model_revision is not None:
                settled = SessionDefaultModel(
                    base.settings.model_profile,
                    origin,
                    base.manual_model_revision,
                    selector=base.model_edit.value
                    if base.model_edit and base.model_edit.value != base.settings.model_profile
                    else "",
                )
            prepared = replace(
                prepared,
                base=replace(
                    base,
                    model_edit=None,
                    manual_model_revision=None,
                    session_scoped_model=False,
                    session_default_model=settled,
                ),
                effective=replace(
                    prepared.effective,
                    model_edit=None,
                    manual_model_revision=None,
                    session_scoped_model=False,
                    session_default_model=settled,
                ),
            )
        elif prepared.base.manual_model_revision is not None:
            if prepared.base.model_edit is None:
                check_model_selection_revision(prepared.base.manual_model_revision)
            else:
                prepared.base.model_edit.commit()
            prepared = replace(
                prepared,
                base=replace(prepared.base, model_edit=None, manual_model_revision=None),
                effective=replace(prepared.effective, model_edit=None, manual_model_revision=None),
            )
        if prepared.base.confirmed_overrides:
            prepared = replace(
                prepared,
                base=replace(prepared.base, confirmed_overrides={}),
                effective=replace(prepared.effective, confirmed_overrides={}),
            )
        composed_current = prepared.runtime_revision == self._runtime_revision
        self._base = prepared.base
        self._session = dict(prepared.session)
        ended = [name for name, version in prepared.released.items() if self._runtime_versions.get(name) == version]
        for name in ended:
            del self._runtime[name], self._runtime_versions[name]
            self._confirmed.pop(name, None)
        if ended:
            # A rebuild prepared before this point composed these choices in.
            self._runtime_revision += 1
        if composed_current:
            self._set_effective(prepared.effective)
        else:
            self._reapply()

    def override(self, **values: Any) -> None:
        """Record a live choice, credited to ``Source.RUNTIME``.

        Kept apart from the load rather than folded into it so that reloading
        and rolling back — both of which replace the whole layered value — can
        do so without deciding what to do about choices they know nothing about.
        """
        self._runtime.update(values)
        self._runtime_revision += 1
        for name in values:
            self._runtime_versions[name] = self._runtime_revision
            self._confirmed.pop(name, None)
        self._reapply()

    @property
    def sandbox_write_revision(self) -> int:
        """The backend and both enable flags form one saved choice."""
        return self._sandbox_write_revision

    def confirm_written(self, written: Mapping[str, Any]) -> None:
        """Note which sandbox and live choices reached the file: *written* maps dotted keys to the values stored.

        Track the sandbox selector as one batch so a reload can retire it
        only after reading the saved choice. Check LIVE overrides individually
        against the choice in force. A newer edit can overtake part of a batch
        and only matching values confirm their runtime overrides.
        """
        if not written.keys().isdisjoint(SANDBOX_KEYS):
            self._sandbox_write_revision += 1
        for key, value in written.items():
            name = _LIVE_FIELDS.get(key)
            if name in self._runtime and self._runtime[name] == value:
                self._confirmed[name] = self._runtime_versions[name]

    def confirmed_overrides(self) -> dict[str, int]:
        """The live choices known to be on disk now (field name → override version).

        Taken before a manual reload reads the files. A choice is released only
        when the file then says something else, and only if it is still the
        same choice when the load is prepared and again when it is installed.
        """
        return dict(self._confirmed)

    @property
    def approval_default_from_env(self) -> bool:
        return self.base.controlling_source_for("approval.default_mode").layer is Source.ENV

    def note_approval_default_written(self, mode: str) -> None:
        """Reflect a successful file write until a manual reload reads a newer default."""
        if self.approval_default_from_env:
            return
        self.override(default_approval_mode=mode)
        self._confirmed["default_approval_mode"] = self._runtime_versions["default_approval_mode"]

    def _overtaken_by(self, loaded: LoadedSettings) -> dict[str, int]:
        """The confirmed choices *loaded* moved past: a hand edit or removal, and not a value it refused.

        A file that still holds the choice releases nothing, so a reload with no
        edit leaves the overlay and every value it decides exactly as they were.
        A value refused in the user's file keeps the choice in force: the warning
        names the bad edit, and the screen has no better value to follow. Another
        layer's refusal (a working directory may not set most of these keys) says nothing
        about that edit.
        """
        rejected = {
            _LIVE_FIELDS.get(warning.key)
            for warning in loaded.warnings
            if warning.rejected and warning.origin.layer is Source.USER
        }
        return {
            name: version
            for name, version in loaded.confirmed_overrides.items()
            if self._runtime_versions.get(name) == version
            and name not in rejected
            and (name not in loaded.file_values or loaded.file_values[name] != self._runtime[name])
        }

    def _compose(
        self, base: LoadedSettings, session: Mapping[str, Any], *, without: Mapping[str, Any] = _EMPTY_MAP
    ) -> LoadedSettings:
        effective = base.overlay(Source.SESSION, **session) if session else base
        runtime = {name: value for name, value in self._runtime.items() if name not in without}
        return effective.overlay(Source.RUNTIME, **runtime) if runtime else effective

    def _reapply(self) -> None:
        """Rebuild the effective value: the load, the session's own choices, then live choices on top.

        Recomputed from ``_base`` every time rather than accumulated, so a
        rollback that restores an older load cannot resurrect an override that
        was replaced in the meantime, and repeating one is a no-op.
        """
        self._set_effective(self._compose(self._base, self._session))

    def _set_effective(self, loaded: LoadedSettings) -> None:
        """Publish live overrides and installed reloads through the same synchronous boundary."""
        previous = self._effective
        self._effective = loaded
        if self._on_change is not None:
            self._on_change(previous.settings, loaded.settings)


def _apply_legacy_process_file_flag(
    values: dict[str, Any], provenance: dict[str, SettingOrigin], sealed: set[str], pins: Mapping[str, Any]
) -> None:
    # Normalize explicit process overrides with the same precedence as startup.
    backend = values.get("sandbox_backend", "")
    file_origin = provenance.get("sandbox.files.enabled")
    if (
        not backend
        or file_origin is None
        or file_origin.layer not in {Source.CLI, Source.ENV}
        or "sandbox_enabled" in pins
        or "sandbox.enabled" in sealed
    ):
        return
    selection = select_backend(
        backend=backend,
        enabled=values.get("sandbox_enabled", False),
        files_enabled=values["sandbox_files_enabled"],
        legacy_process_flag=values["sandbox_files_enabled"],
    )
    if selection.problem or selection.backend != SandboxBackend.PROCESS:
        return
    if selection.backend != backend:
        if "sandbox_backend" in pins or "sandbox.backend" in sealed:
            return
        values["sandbox_backend"] = selection.backend
        provenance["sandbox.backend"] = file_origin
    values["sandbox_enabled"] = selection.enabled
    provenance["sandbox.enabled"] = file_origin


def load_settings(
    *,
    workdir: Path | None = None,
    eval_context: EvalContext = DEFAULT_EVAL_CONTEXT,
    env: Mapping[str, str] | None = None,
    manual_reload: bool = False,
    reload_sandbox: bool = False,
    session_scoped_model: bool = False,
    session_default_model: SessionDefaultModel | None = None,
    user_settings_preview: YamlPreview | None = None,
    **pins: Any,
) -> LoadedSettings:
    """Assemble settings from every source, resolving each key downwards.

    Args:
        workdir: Directory whose settings layer applies —
            ``<root>/.chrys/settings.yaml``, behind ``workdir.config_enabled``.
            ``None`` loads without a working directory layer, which is what a caller
            that serves no particular root (the ACP manager base) means by it.
            The root a caller passes is a trust decision, not a discovery
            hint: there is deliberately no walk upwards from it.
        eval_context: Frontend policy in force. Must be passed at load time —
            the working directory layer is evaluated *during* the load, so substituting
            it afterwards would arrive after the verdicts it informs.
        env: Environment to read instead of ``os.environ``. Tests inject here;
            production passes nothing.
        manual_reload: Read the files strictly, judge an external model edit and
            read the sandbox selection without the inherited fork overlay.
        reload_sandbox: Read a saved sandbox edit without the inherited fork
            selection, leaving model and profile reload behavior unchanged.
        session_scoped_model: With ``manual_reload``, decide the default model
            for this session from the launch and the file, without reading or
            racing the process pointer.
        session_default_model: What this session settled on earlier; it outranks
            the process pointer. A pin in *pins* outranks it in turn.
        user_settings_preview: Read the projected user layer without loading the working directory
            or updating the live document cache.
        **pins: Explicit per-caller values that outrank every source, e.g. a
            session's restored model profile or a frontend's own default.
    """
    if env is not None:
        # An injected environment is the whole environment: hermetic, and not
        # this process's, so nothing about the real one may leak into it.
        source: Mapping[str, str] = env
        real_process = False
    else:
        # The environment layer is the environment *as bootstrap found it*.
        # Reading it live would let anything that writes ``os.environ`` mid-run
        # mint an ENV-layer setting that outranks the user's document and is
        # then reported as a shell export they never made — and would make two
        # loads of the same files disagree. Before bootstrap there is no
        # snapshot and the live environment is still the real one.
        snapshot = process_env_snapshot()
        source = snapshot.values if snapshot is not None else os.environ
        real_process = True

    if _FRONTEND_DEFAULT_FIELD in pins:
        # It is an input to the load, not a value the load produces, and the
        # working directory layer's tighten/loosen verdicts are evaluated against it. A
        # pin would arrive after those verdicts and be silently overwritten
        # here, so say so instead.
        msg = f"{_FRONTEND_DEFAULT_FIELD} is set through eval_context, not as a pin"
        raise TypeError(msg)

    values: dict[str, Any] = {}
    provenance: dict[str, SettingOrigin] = {}
    specs = specs_by_field(Settings)
    # An injected environment asks for a hermetic load, so it turns the file
    # layers off along with the real environment — a test passing ``env={}``
    # must not read the developer's own ``~/.chrys`` *or* the working directory files:
    # hermetic means hermetic, whatever root was passed alongside.
    revision = model_selection_revision() if manual_reload or session_scoped_model else None
    # Project settings and discovery notices belong to the actual directory after restoration.
    if user_settings_preview is not None:
        workdir = None
    # Resolved once: the layer is read from this directory and the load carries
    # its identity, so a link retargeted during the load cannot pair one
    # folder's values with another folder's identity.
    directory = _resolved_directory(workdir) if workdir is not None else None
    workdir_identity = path_identity(directory) if directory is not None else None
    file_layers = (
        _read_file_layers(
            specs, workdir, directory=directory, strict=manual_reload, user_settings_preview=user_settings_preview
        )
        if env is None
        else None
    )
    # Phase one: the working directory trust domain is audited completely before any
    # winner is chosen, so a working directory value a higher layer shadows still gets
    # its policy verdict and its warning.
    directory_layer = (
        _workdir_layers(specs, file_layers, eval_context) if file_layers is not None else _NO_WORKDIR_LAYERS
    )

    # A trusted common selector owns the backend, even when explicitly off.
    # The project may request legacy process protection only without one.
    common_sandbox_selection = any(
        name == "sandbox_enabled" or not coerced.usable or bool(coerced.value)
        for name in ("sandbox_backend", "sandbox_enabled")
        for coerced, origin in _layers(name, specs[name], pins, source, real_process, file_layers, directory_layer)
        if origin.layer is not Source.WORKDIR
    )

    warnings: list[SettingsWarning] = list(directory_layer.warnings)
    sealed: set[str] = set()

    for name, entry in specs.items():
        checked_user = False
        for coerced, origin in _layers(name, entry, pins, source, real_process, file_layers, directory_layer):
            if name == "sandbox_files_enabled" and common_sandbox_selection and origin.layer is Source.WORKDIR:
                continue
            checked_user |= origin.layer is Source.USER
            if coerced.status is CoerceStatus.INVALID:
                # Working directory verdicts were already reported whole in phase one
                # (shadowed-still-warns); consulting one here only decides.
                if origin.layer is not Source.WORKDIR:
                    warnings.append(SettingsWarning(key=entry.key, origin=origin, outcome=coerced))
                if entry.invalid_policy is InvalidPolicy.SAFE_DEFAULT:
                    # Stop the walk. The built-in default is the safe landing
                    # spot this policy names, and no lower layer may replace it
                    # — which is also what makes "sealed" imply "source is
                    # DEFAULT": nothing below ever gets to write the key.
                    sealed.add(entry.key)
                    break
                continue
            if coerced.status is CoerceStatus.CLAMPED:
                warnings.append(SettingsWarning(key=entry.key, origin=origin, outcome=coerced))
            values[name] = coerced.value
            provenance[entry.key] = origin
            break
        # Trust-gated cleanup settings must still record an invalid or ambiguous
        # (duplicate dotted+nested) user YAML leaf even when shadowed by ENV/pin.
        if file_layers is not None and entry.key in IDLE_CLEANUP_SETTING_KEYS:
            if entry.key in file_layers.duplicate_keys:
                warnings.append(
                    SettingsWarning(
                        key=entry.key,
                        origin=SettingOrigin(layer=Source.USER, path=file_layers.user_yaml_path),
                        outcome=invalid(file_layers.user_yaml.get(entry.key), CoerceReason.DUPLICATE_YAML_KEY),
                    )
                )
            elif not checked_user and entry.key in file_layers.user_yaml:
                user_verdict = entry.coerce(file_layers.user_yaml[entry.key])
                if user_verdict.status is CoerceStatus.INVALID:
                    warnings.append(
                        SettingsWarning(
                            key=entry.key,
                            origin=SettingOrigin(layer=Source.USER, path=file_layers.user_yaml_path),
                            outcome=user_verdict,
                        )
                    )

    fork_selection = None
    requested_sandbox_selection = None
    if real_process:
        from chrys.foundation import guard

        if "sandbox_files_enabled" not in pins:
            flag = guard.startup_file_flag()
            if flag is not None:
                values["sandbox_files_enabled"] = flag
                provenance["sandbox.files.enabled"] = SettingOrigin(layer=Source.CLI)
        if not (manual_reload or reload_sandbox):
            fork_selection = guard.startup_fork_selection()
        if fork_selection is not None:
            # Restart routing needs the request before the inherited selector masks it.
            _apply_legacy_process_file_flag(values, provenance, sealed, pins)
            backend = values.get("sandbox_backend", "")
            files_enabled = values.get("sandbox_files_enabled", False)
            if not sealed.isdisjoint(SANDBOX_KEYS):
                # No backend can be selected. Preserve the rejected request
                # separately from the inherited choice and its cleared seals.
                requested_sandbox_selection = SandboxSelection("", False)
            elif backend or "sandbox.enabled" in provenance or "sandbox.files.enabled" in provenance:
                # The selector's default is not a backend change in a forked window.
                requested_sandbox_selection = select_backend(
                    backend=backend,
                    enabled=values.get("sandbox_enabled", False),
                    files_enabled=files_enabled,
                )
            # Apply the forked window's inherited startup snapshot across
            # startup and ordinary workspace switches without exporting
            # CHRYS_SANDBOX_* env vars, while letting explicit reloads read YAML.
            if "sandbox_backend" not in pins:
                values["sandbox_backend"] = fork_selection.backend
                provenance["sandbox.backend"] = SettingOrigin(layer=Source.CLI)
                sealed.discard("sandbox.backend")
            if "sandbox_enabled" not in pins:
                values["sandbox_enabled"] = fork_selection.enabled
                provenance["sandbox.enabled"] = SettingOrigin(layer=Source.CLI)
                sealed.discard("sandbox.enabled")
            if "sandbox_files_enabled" not in pins:
                values["sandbox_files_enabled"] = (
                    fork_selection.backend == SandboxBackend.PROCESS and fork_selection.enabled
                )
                provenance["sandbox.files.enabled"] = SettingOrigin(layer=Source.CLI)

    _apply_legacy_process_file_flag(values, provenance, sealed, pins)

    # The frontend's retry policy is a property of how Chrys was launched, not
    # a configured value, so it never appears in any file and is never saved.
    values[_FRONTEND_DEFAULT_FIELD] = eval_context.frontend_default_max_transient_retries
    provenance["llm.retry.frontend_default"] = SettingOrigin(layer=Source.RUNTIME)

    # A pin naming a field that carries no spec still has to reach the instance;
    # an unknown name falls out of ``Settings(**values)`` as a ``TypeError``.
    values.update({name: value for name, value in pins.items() if name not in specs})

    raw_model = file_layers.user_yaml.get(MODEL_POINTER_KEY) if file_layers else None
    file_model = raw_model.strip() if isinstance(raw_model, str) else ""
    edit = None
    if session_default_model is not None and model_selection_revision() != session_default_model.revision:
        session_default_model = None
    if session_default_model is not None and "model_profile" not in pins:
        values["model_profile"] = session_default_model.value
        provenance[MODEL_POINTER_KEY] = session_default_model.origin
    if manual_reload and file_layers and "model_profile" not in pins:
        if MODEL_POINTER_KEY in file_layers.user_yaml and raw_model is not None and not isinstance(raw_model, str):
            raise ConfigValueError(MODEL_ID_EXPECTED.bind(path=DisplayPath(str(file_layers.user_yaml_path))))
        edit = (session_model_decision if session_scoped_model else external_model_edit)(
            file_model,
            file_origin=SettingOrigin(layer=Source.USER, path=file_layers.user_yaml_path)
            if file_model
            else SettingOrigin(layer=Source.DEFAULT),
            exported=source.get(MODEL_POINTER_ENV, "").strip(),
        )
        # A session-local --model outranks file edits without publishing it to child processes.
        if not session_scoped_model and session_default_model and session_default_model.origin.layer is Source.CLI:
            edit = None
        if edit is not None:
            values["model_profile"] = edit.value
            provenance[MODEL_POINTER_KEY] = edit.origin
    file_values: dict[str, Any] = {}
    if manual_reload and file_layers is not None:
        for name, entry in specs.items():
            if not entry.persist:
                continue
            if name in directory_layer.values and not (name == "sandbox_files_enabled" and common_sandbox_selection):
                file_values[name] = directory_layer.values[name]
            elif entry.key in file_layers.user_yaml:
                verdict = _user_doc_verdict(entry, file_layers.user_yaml[entry.key])
                if verdict.usable:
                    file_values[name] = verdict.value
    if revision is not None and not (session_scoped_model and "model_profile" in pins):
        check_model_selection_revision(revision)
    settings = Settings(**values)
    return LoadedSettings(
        settings=settings,
        workdir_identity=workdir_identity,
        inherited_sandbox_selection=fork_selection,
        requested_sandbox_selection=requested_sandbox_selection,
        file_values=file_values,
        file_model=file_model,
        model_edit=edit,
        manual_model_revision=revision,
        session_scoped_model=session_scoped_model,
        session_default_model=session_default_model,
        document_error=file_layers.error if file_layers else None,
        provenance=provenance,
        warnings=tuple(warnings),
        sealed_keys=frozenset(sealed),
        unknown_keys=file_layers.unknown_keys if file_layers is not None else (),
        trust_conflicts=file_layers.trust_conflicts if file_layers is not None else (),
        dormant_workdir=directory_layer.dormant,
        dormant_workdir_sources=(
            _dormant_workdir_sources(settings, workdir) if file_layers is not None and workdir is not None else ()
        ),
    )


_WORKDIR_HOOKS_FILE_NAMES: Final = ("hooks.yaml", "hooks.yml", "hooks.json")


def _holds_skill(directory: Path, depth: int = 0) -> bool:
    """Whether *directory* has a ``SKILL.md`` as deep as skill discovery looks.

    Mirrors ``service/skills/loader.py::discover_skill_directories``: the
    folder itself and two levels below it.
    """
    if (directory / "SKILL.md").is_file():
        return True
    if depth >= 2 or not directory.is_dir():
        return False
    try:
        children = [child for child in directory.iterdir() if child.is_dir()]
    except OSError:
        return False  # Discovery skips a folder it cannot list, and goes on with the rest.
    return any(_holds_skill(child, depth + 1) for child in children)


def _dormant_workdir_sources(settings: Settings, workdir: Path) -> tuple[DormantWorkdirSource, ...]:
    """The working directory hooks and skills *workdir* holds that their setting keeps unloaded.

    A workspace rooted at the user's home names the user's own hooks and skills
    folders again; those load as the user's and are never reported.
    """
    found: list[DormantWorkdirSource] = []
    try:
        if not settings.workdir_hooks_enabled:
            hooks_dir = workdir / ".chrys" / "hooks"
            if not is_same_entry(hooks_dir, user_settings_path().parent / "hooks"):
                hooks_file = next(
                    (hooks_dir / name for name in _WORKDIR_HOOKS_FILE_NAMES if (hooks_dir / name).is_file()), None
                )
                if hooks_file is not None:
                    found.append(DormantWorkdirSource(key="workdir.hooks_enabled", path=hooks_file))
        if not settings.workdir_skills_enabled:
            skills_dir = workdir / ".agents" / "skills"
            if skills_dir.is_dir() and not is_same_entry(skills_dir, Path.home() / ".agents" / "skills"):
                from chrys.foundation import guard

                # The new workspace may still be a preview. Scope the reader
                # to this scan without installing the candidate workspace.
                with guard.current().workspace_reads((str(workdir),)):
                    if _holds_skill(skills_dir):
                        found.append(DormantWorkdirSource(key="workdir.skills_enabled", path=skills_dir))
    except OSError:
        # A notice, never a reason to fail a settings load.
        logger.debug("Could not check %s for working directory hooks or skills", workdir, exc_info=True)
    return tuple(found)


@dataclass(frozen=True, slots=True)
class _FileLayers:
    """The file-borne layers, read once per load, whole.

    Reading happens here and not in :func:`_layers` because a settings document
    is parsed once for every key it mentions — one pinned field cannot excuse
    the loader from reading the rest of the file.
    """

    user_yaml: Mapping[str, Any]
    """Dotted key → raw value, from ``~/.chrys/settings.yaml``."""

    user_yaml_path: Path
    unknown_keys: tuple[str, ...]
    trust_conflicts: tuple[str, ...]
    duplicate_keys: frozenset[str] = frozenset()

    error: MessageRef | None = None
    workdir_yaml: Mapping[str, Any] = _EMPTY_MAP
    """Dotted key → raw value, from ``<root>/.chrys/settings.yaml``."""

    workdir_yaml_unknown: tuple[str, ...] = ()
    workdir_yaml_path: Path | None = None
    """``None`` when no distinct working directory document applies."""


def _resolved_directory(workdir: Path) -> Path:
    """Return the physical directory *workdir* names, or *workdir* as spelled.

    A path the system cannot open as spelled (``missing/..``, or an
    extended-length Windows path, which Windows does not fold) is kept as spelled, so the file
    read fails or succeeds as it would unresolved instead of reading whichever
    folder lexical folding lands on.
    """
    if not os.path.isdir(workdir):
        return workdir
    try:
        return Path(os.path.realpath(workdir, strict=True))
    except OSError:
        return workdir


def _read_file_layers(
    specs: Mapping[str, SettingSpec],
    workdir: Path | None,
    *,
    directory: Path | None,
    strict: bool = False,
    user_settings_preview: YamlPreview | None = None,
) -> _FileLayers | None:
    """Read the file-borne layers, or ``None`` before bootstrap froze the env.

    The working directory layer is read from *directory*, the resolved
    *workdir*; its path is reported as spelled under *workdir*.

    The snapshot gate is the hermeticity gate: a process that never called
    :func:`freeze_process_env` — every test that constructs settings directly —
    has not opted into this machine's home directory, so the files stay
    unread rather than leaking one developer's ``~/.chrys`` into assertions.
    """
    snapshot = process_env_snapshot()
    if snapshot is None:
        return None
    yaml_path = user_settings_path()
    read = read_yaml_document(yaml_path, strict=strict, preview=user_settings_preview)
    doc = read.doc or {}
    trust_conflicts: list[str] = []
    settings_edit(doc, on_conflict=trust_conflicts.append)
    known_keys = frozenset(entry.key for entry in specs.values())
    duplicate_keys: set[str] = set()
    values, unknown = flatten_user_doc(doc, known_keys, on_duplicate=duplicate_keys.add)

    workdir_yaml: Mapping[str, Any] = _EMPTY_MAP
    workdir_yaml_unknown: tuple[str, ...] = ()
    workdir_yaml_path: Path | None = None
    if workdir is not None and directory is not None:
        candidate = directory / ".chrys" / "settings.yaml"
        # A workspace rooted at the user's home names the user document again.
        # It remains the trusted USER layer; reading it a second time as an
        # untrusted WORKDIR layer would reject preferences and, with the gate
        # off, report the user's own settings as dormant working directory configuration.
        if not is_same_entry(candidate, yaml_path):
            workdir_yaml_path = workdir / ".chrys" / "settings.yaml"
            # Same empty-on-unparseable rule as the user document, read without
            # lock, backup or repair — the file lives in someone's working tree.
            gate = specs["workdir_config_enabled"]
            trusted = _user_doc_verdict(gate, values.get(gate.key)).value is True
            from chrys.foundation import guard

            with guard.current().workdir_config_reads(candidate):
                workdir_doc = (
                    read_yaml_doc_readonly(candidate, strict=strict and trusted, shown_as=workdir_yaml_path) or {}
                )
            settings_edit(workdir_doc)
            workdir_yaml, workdir_yaml_unknown = flatten_user_doc(workdir_doc, known_keys)

    return _FileLayers(
        error=read.error,
        user_yaml=values,
        user_yaml_path=yaml_path,
        unknown_keys=unknown,
        trust_conflicts=tuple(trust_conflicts),
        duplicate_keys=frozenset(duplicate_keys),
        workdir_yaml=workdir_yaml,
        workdir_yaml_unknown=workdir_yaml_unknown,
        workdir_yaml_path=workdir_yaml_path,
    )


@dataclass(frozen=True, slots=True)
class _WorkdirLayers:
    """Phase-one verdicts for the working directory trust domain, taken whole.

    ``values`` holds only what survived the policy — already coerced to
    canonical, so phase two contributes it without a second verdict and a
    shadowed value never re-warns. Everything that did not survive is in
    ``warnings`` (or ``dormant``, when the gate was off and no per-key
    question was ever asked).
    """

    values: Mapping[str, Any] = _EMPTY_MAP
    """Field name → canonical value accepted from ``<root>/.chrys/settings.yaml``."""

    rejected: Mapping[str, Coerced] = _EMPTY_MAP
    """Field name → the phase-one verdict on a value the working directory may set but wrote wrong.

    Only genuine value invalids — a policy rejection
    (:attr:`CoerceReason.NOT_ALLOWED_IN_WORKDIR`,
    :attr:`CoerceReason.LOOSENS_USER_BASELINE`) means the layer had no standing
    for the key at all and stays mute in phase two. A garbage value on a key the
    whitelist *does* grant is a different thing: the layer had standing and
    spoke unintelligibly, and phase two must see that so
    :attr:`InvalidPolicy.SAFE_DEFAULT` can land the key on the built-in default
    instead of letting the bad value uncap whatever a lower layer holds.
    """

    warnings: tuple[SettingsWarning, ...] = ()
    dormant: tuple[DormantWorkdirConfig, ...] = ()


_NO_WORKDIR_LAYERS = _WorkdirLayers()


def _user_doc_verdict(entry: SettingSpec, raw: Any) -> Coerced:
    """One user-document value's verdict, including the written-``null`` case."""
    coerced = entry.coerce(raw)
    if coerced.status is CoerceStatus.MISSING and raw is None and kind_accepts(entry.kind, raw):
        # A written ``null`` is a value, not a blank. The document is typed
        # — unlike an env string, which is why the coercers read a blank as
        # "say nothing" — and :func:`persist` writes exactly this spelling
        # for an ``OPTIONAL_INT`` the user cleared. Dropping it here would
        # make "no timeout" unstorable: the panel writes ``null``, the load
        # ignores it, and the field snaps back to its default with no
        # warning. Only ``null`` is read back this way, and
        # :func:`kind_accepts` is what makes that exact: it accepts ``None``
        # for no other kind. ``""`` deliberately stays a blank — persisting
        # an empty value removes the key instead of writing one, so an
        # empty string in the document is a hand-edit that most likely
        # means "unset", which is what falling through already gives.
        coerced = Coerced(status=CoerceStatus.VALID, value=raw)
    return coerced


def _default_user_baseline(specs: Mapping[str, SettingSpec], file_layers: _FileLayers) -> Settings:
    """``DEFAULT + USER`` merged — what every working directory verdict compares against.

    The *semantic* baseline, never the effective value: the layers above the
    working directory (env, CLI, pins) are other people's decisions for this process,
    and measuring a repository's tightening against them would let the
    environment move the fence the user set. This is also where the gate is
    read — ``workdir.config_enabled`` counts only from here, because reading
    it from any layer a working directory file feeds would let the layer authorise
    itself.
    """
    values: dict[str, Any] = {}
    for name, entry in specs.items():
        if not entry.persist or entry.key not in file_layers.user_yaml:
            continue
        coerced = _user_doc_verdict(entry, file_layers.user_yaml[entry.key])
        if coerced.usable:
            values[name] = coerced.value
    return Settings(**values)


_WORKDIR_POLICY_REASONS = frozenset({CoerceReason.NOT_ALLOWED_IN_WORKDIR, CoerceReason.LOOSENS_USER_BASELINE})
"""Rejections that mean "the working directory has no standing here", not "bad value"."""


def _workdir_verdict(
    name: str,
    entry: SettingSpec,
    raw: Any,
    *,
    baseline: Settings,
    baseline_values: Mapping[str, Any],
    eval_context: EvalContext,
) -> Coerced:
    """One working directory value through the whole gauntlet, in the fixed order.

    Policy first (a denied key's value is not worth a grammar opinion), then
    the coercer to a canonical value, then the direction check against the
    user baseline — on the *canonical* value, so ``60`` clamped to ``50`` is
    judged as the ``50`` that would actually apply. ``MISSING`` means the
    layer says nothing (``null`` and blanks are absences here, never values:
    the written-``null`` reading belongs to the document the panel writes,
    and nothing writes these).
    """
    if entry.workdir_merge is WorkdirMerge.DENY or not entry.persist:
        return invalid(raw, CoerceReason.NOT_ALLOWED_IN_WORKDIR)
    coerced = entry.coerce(raw)
    if not coerced.usable:
        return coerced
    if not _within_workdir_bounds(name, entry, coerced.value, baseline, baseline_values, eval_context):
        return invalid(raw, CoerceReason.LOOSENS_USER_BASELINE)
    return coerced


def _within_workdir_bounds(
    name: str,
    entry: SettingSpec,
    value: Any,
    baseline: Settings,
    baseline_values: Mapping[str, Any],
    eval_context: EvalContext,
) -> bool:
    """Whether *value* respects the field's merge direction over the baseline."""
    merge = entry.workdir_merge
    if merge is WorkdirMerge.FREE:
        return True
    current = baseline_values[name]
    if merge is WorkdirMerge.ENABLE_ONLY:
        return bool(value) or not bool(current)
    if merge is WorkdirMerge.DISABLE_ONLY:
        return not bool(value) or bool(current)
    # TIGHTEN_ONLY — the spec's ``__post_init__`` guarantees the comparator.
    semantic = entry.semantic_value
    if semantic is None:
        raise RuntimeError("A tighten-only setting requires a semantic comparator.")
    return semantic(replace(baseline, **{name: value}), eval_context) <= semantic(baseline, eval_context)


def _workdir_layers(
    specs: Mapping[str, SettingSpec],
    file_layers: _FileLayers,
    eval_context: EvalContext,
) -> _WorkdirLayers:
    """Audit the working directory document completely — phase one of the load."""
    yaml_path = file_layers.workdir_yaml_path
    if yaml_path is None:
        return _NO_WORKDIR_LAYERS

    baseline = _default_user_baseline(specs, file_layers)
    if not baseline.workdir_config_enabled:
        keys = (*file_layers.workdir_yaml, *file_layers.workdir_yaml_unknown)
        if not keys:
            return _NO_WORKDIR_LAYERS
        return _WorkdirLayers(dormant=(DormantWorkdirConfig(path=yaml_path, keys=keys),))

    baseline_values = asdict(baseline)
    warnings: list[SettingsWarning] = []
    origin = SettingOrigin(layer=Source.WORKDIR, path=yaml_path)

    # An unknown key in the *user* document is tolerated as a downgrade
    # artefact; in a working directory file it is simply not something a repository
    # may configure, and the warning has to name which file said so.
    warnings.extend(
        SettingsWarning(key=dotted, origin=origin, outcome=invalid("", CoerceReason.NOT_ALLOWED_IN_WORKDIR))
        for dotted in file_layers.workdir_yaml_unknown
    )

    by_key = {entry.key: (name, entry) for name, entry in specs.items()}
    values: dict[str, Any] = {}
    rejected: dict[str, Coerced] = {}
    for dotted, raw in file_layers.workdir_yaml.items():
        name, entry = by_key[dotted]
        coerced = _workdir_verdict(
            name,
            entry,
            raw,
            baseline=baseline,
            baseline_values=baseline_values,
            eval_context=eval_context,
        )
        if coerced.status is CoerceStatus.MISSING:
            continue
        if not coerced.usable or coerced.status is CoerceStatus.CLAMPED:
            warnings.append(SettingsWarning(key=dotted, origin=origin, outcome=coerced))
        if coerced.usable:
            values[name] = coerced.value
        elif coerced.reason not in _WORKDIR_POLICY_REASONS:
            rejected[name] = coerced

    return _WorkdirLayers(values=values, rejected=rejected, warnings=tuple(warnings))


def _layers(
    name: str,
    entry: SettingSpec,
    pins: Mapping[str, Any],
    source: Mapping[str, str],
    real_process: bool,
    file_layers: _FileLayers | None,
    workdir: _WorkdirLayers,
) -> Iterator[tuple[Coerced, SettingOrigin]]:
    """Yield each layer's verdict for one field, **highest precedence first**.

    Resolving downwards is what makes a rejected value local to its own layer.
    Sweeping upwards instead — the shape this had while there was only one
    layer — a high layer's typo could seal a key that a pin above it had
    already answered, so the pin would be recorded as the effective source
    while the value in force was the built-in default.

    A generator, so a layer that nothing asks about costs nothing to skip.

    Note what this is *not*: it is not where a file gets read. A settings
    document is parsed once, whole, for every key it mentions — one pinned
    field cannot excuse the loader from reading the rest of the file — and the
    working directory layer's values must be policy-checked and their rejections reported
    even when a higher layer shadows them. The reading happens in
    :func:`_read_file_layers` before this function is ever called, and it keeps
    the one job it has: picking the winner.
    """
    if name in pins:
        yield _pinned(entry, pins[name]), SettingOrigin(layer=Source.SESSION)

    if entry.env is not None:
        # The model-profile pointer is the one environment name that is *not* a
        # bootstrap fact: activation, ``--model`` and session restore write it
        # mid-run, and the reload that immediately follows has to see what was
        # just written rather than the value the process started with. Its
        # value and its origin are taken in a single read, because they are one
        # state: fetched separately, a write landing between the two hands this
        # layer one writer's value under another writer's origin, and naming
        # the writer is the only thing the layer adds over the carrier. An
        # unregistered value is a real shell export and stays ``ENV``. Injected
        # test environments are hermetic, so the process-global registration
        # only speaks for the process environment.
        if real_process and entry.env == MODEL_POINTER_ENV:
            raw, registered = get_model_pointer()
            origin = registered if registered is not None else SettingOrigin(layer=Source.ENV)
        else:
            raw = source.get(entry.env, "")
            origin = SettingOrigin(layer=Source.ENV)
        # Presence is read off the value because the coercers already fold a
        # blank string into ``MISSING``; an exported empty name never spoke.
        if raw:
            coerced = (entry.env_coerce or entry.coerce)(raw)
            if coerced.status is not CoerceStatus.MISSING:
                yield coerced, origin

    if file_layers is None:
        return

    # The working directory layer contributes what phase one already judged, at the
    # verdict it judged it — a shadowed working directory value was audited there, so
    # nothing here may warn a second time. Accepted values arrive canonical;
    # a value invalid arrives as its ``INVALID`` verdict, because the walk is
    # where ``SAFE_DEFAULT`` turns "this layer wrote garbage on a dangerous
    # key" into a seal, and a verdict that never enters the walk can never
    # seal (the exact uncap-the-backstop path the policy exists to close).
    if name in workdir.values:
        yield (
            Coerced(status=CoerceStatus.VALID, value=workdir.values[name]),
            SettingOrigin(layer=Source.WORKDIR, path=file_layers.workdir_yaml_path),
        )
    elif name in workdir.rejected:
        yield (
            workdir.rejected[name],
            SettingOrigin(layer=Source.WORKDIR, path=file_layers.workdir_yaml_path),
        )

    # ``persist=False`` marks a field runtime-only: :func:`persist` refuses to
    # write it, and for the same reason a hand-written spelling does not load.
    if entry.persist and entry.key in file_layers.user_yaml:
        coerced = _user_doc_verdict(entry, file_layers.user_yaml[entry.key])
        if coerced.status is not CoerceStatus.MISSING:
            yield coerced, SettingOrigin(layer=Source.USER, path=file_layers.user_yaml_path)


def _pinned(entry: SettingSpec, value: Any) -> Coerced:
    """Accept one caller-supplied value for *entry*, or raise.

    Pins come from our own code — a restored session, a frontend's own default
    — so a wrong one is a bug no user can fix and no warning can route around.
    They are also the one layer that reaches ``Settings`` without passing a
    coercer, which is why the check has to be made here rather than trusted:
    ``tools.result.ceiling_tokens`` declares ``SAFE_DEFAULT`` precisely so a bad
    value cannot uncap the backstop, and a pinned ``-1`` would do exactly that,
    because the consumer reads any non-positive ceiling as "no ceiling".

    Two checks, because neither alone is enough. :func:`kind_accepts` answers
    the type question a coercer cannot (``None`` and ``""`` are real values for
    the fields that declare them, not blanks to be dropped); the coercer answers
    the domain question a type cannot. A value the coercer has nothing to say
    about — those spellings, which come back ``MISSING`` — is taken verbatim.

    ``Kind.ENUM`` is the exception, because it is the one kind whose domain is
    written down in full: ``choices`` *is* the domain, so a value outside it is
    outside the domain by construction, and there is no unset spelling left over
    to mean anything. Everywhere else the blank carries meaning the coercer
    cannot see — ``model_profile=""`` is "no pinned profile", and ACP's
    ``ask_user_timeout_seconds=None`` is "no timeout, the client owns timing" —
    so those stay verbatim. Without the exception a blank sails past the
    canonical check below and lands in ``Settings`` as a value no ``choices``
    list contains, and, because a rejected value is what seals a dangerous key,
    it takes the seal with it: pinning ``default_approval_mode=""`` over an
    ``ENV`` value that failed its coercer leaves the key holding ``""``,
    unsealed, credited to the pin.
    """
    if not kind_accepts(entry.kind, value):
        msg = f"{entry.key}: {type(value).__name__} is not a valid {entry.kind.name} value"
        raise TypeError(msg)
    coerced = entry.coerce(value)
    if coerced.status is CoerceStatus.MISSING:
        if entry.kind is Kind.ENUM:
            # ``choices`` may be a ChoiceProvider, whose members only a higher
            # layer can enumerate — name it rather than pretending to list it.
            offered = list(entry.choices) if isinstance(entry.choices, tuple) else entry.choices
            msg = f"{entry.key}: {value!r} is not one of {offered}"
            raise TypeError(msg)
        return Coerced(status=CoerceStatus.VALID, value=value)
    if coerced.status is not CoerceStatus.VALID:
        msg = f"{entry.key}: {value!r} is not a valid value ({coerced.status.name.lower()})"
        raise TypeError(msg)
    if coerced.value != value:
        # A pin that only survives normalisation is still a caller passing the
        # wrong thing: it would be stored as one value and echoed back to the
        # panel as another, and the caller would never learn which won.
        msg = f"{entry.key}: {value!r} is not canonical; pass {coerced.value!r}"
        raise TypeError(msg)
    return coerced


_KIND_REASONS: Final = {
    Kind.BOOL: CoerceReason.EXPECTED_BOOL,
    Kind.INT: CoerceReason.EXPECTED_INT,
    Kind.OPTIONAL_INT: CoerceReason.EXPECTED_INT,
    Kind.FLOAT: CoerceReason.EXPECTED_NUMBER,
    Kind.TEXT: CoerceReason.EXPECTED_TEXT,
    Kind.ENUM: CoerceReason.NOT_A_CHOICE,
    Kind.PATH: CoerceReason.EXPECTED_TEXT,
}
"""How to word the rejection when a value's *type* is what disqualified it."""


@dataclass(frozen=True, slots=True)
class PersistResult:
    """What one :func:`persist` call did, in full.

    Mirrors :class:`LoadedSettings`' contract: a caller gets the outcome and
    the rejections together, and the panel that ignores ``rejected`` is the
    panel that cannot say why a field snapped back to its old value.
    """

    written: Mapping[str, Any]
    """Dotted key → the canonical value actually stored (post-clamp)."""

    rejected: Mapping[str, Coerced]
    """Dotted key → the verdict that kept the whole batch out of the file.

    A policy rejection can name a key outside the patch when rewriting the
    document would change that policy.
    """

    cleanup_confirmation: tuple[IdleCleanupPolicy, ...] = ()
    """Cleanup scopes the write guard refused, frozen under the document lock.

    An empty path means cleanup cannot run at the proposed location. It can
    be acknowledged by the panel but cannot authorize deletion anywhere.
    """

    @property
    def ok(self) -> bool:
        return not self.rejected

    def require_saved(self) -> None:
        """Raise a configuration error before a caller publishes a rejected write."""
        if self.ok:
            return
        raise ConfigValueError(
            self.cleanup_confirmation_message() or INVALID_SETTING.bind(key=DisplaySequence(tuple(self.rejected)))
        )

    def confirm(self, handle: SettingsHandle) -> None:
        """Publish a successful write even when no settings editor is open."""
        self.require_saved()
        handle.confirm_written(self.written)
        if "approval.default_mode" in self.written:
            handle.note_approval_default_written(self.written["approval.default_mode"])

    def cleanup_confirmation_message(self) -> MessageRef | None:
        if any(verdict.reason is CoerceReason.IDLE_CLEANUP_CONFIRMATION_REQUIRED for verdict in self.rejected.values()):
            return IDLE_CLEANUP_SAVE_REJECTED.bind(keys=DisplaySequence(tuple(self.rejected)))
        return None


_IDLE_CLEANUP_KEY = "mutations.snapshot.max_idle_days"
_SESSION_ROOT_KEY = "storage.session_root_dir"
IDLE_CLEANUP_SETTING_KEYS = frozenset({_IDLE_CLEANUP_KEY, _SESSION_ROOT_KEY})


type IdleCleanupPolicy = tuple[int, str]
type ConfirmedIdleCleanup = IdleCleanupPolicy | tuple[IdleCleanupPolicy, ...]


def _has_ambiguous_idle_cleanup_keys(keys: Iterable[str]) -> bool:
    return any(
        key == invalid_key or key.startswith(f"{invalid_key}.")
        for invalid_key in keys
        for key in IDLE_CLEANUP_SETTING_KEYS
    )


def trusted_idle_cleanup_days(loaded: LoadedSettings) -> int:
    """Return the retention a loaded user configuration can authorize."""
    days = loaded.settings.mutation_snapshot_max_idle_days
    if isinstance(days, bool) or days <= 0 or loaded.document_error is not None:
        return 0
    if _has_ambiguous_idle_cleanup_keys(loaded.unknown_keys) or any(
        warning.rejected and warning.key in IDLE_CLEANUP_SETTING_KEYS and warning.origin.layer is not Source.WORKDIR
        for warning in loaded.warnings
    ):
        return 0
    root = loaded.settings.session_root_dir.strip()
    return days if not root or absolute_session_root(root) is not None else 0


def resolve_cleanup_sessions_target(raw_root: str) -> str:
    """Resolve the path shown in a cleanup confirmation, even before the directory exists."""
    from chrys.foundation.config.settings import default_session_root_dir
    from chrys.foundation.platform.paths import real_path

    root = absolute_session_root(raw_root) if raw_root.strip() else default_session_root_dir()
    if root is None:
        return ""
    try:
        return str(real_path(root / "sessions"))
    except OSError, RuntimeError, ValueError:
        return ""


def _cleanup_policy_in_doc(
    doc: Mapping[str, Any],
    by_key: Mapping[str, SettingSpec],
    known_keys: frozenset[str],
    *,
    env_source: Mapping[str, str] | None = None,
) -> IdleCleanupPolicy:
    """Project the policy a rewrite could enable, before verifying the opened directory."""
    duplicate_keys: set[str] = set()
    flat, unknown = flatten_user_doc(doc, known_keys, on_duplicate=duplicate_keys.add)
    if _has_ambiguous_idle_cleanup_keys(unknown) or IDLE_CLEANUP_SETTING_KEYS.intersection(duplicate_keys):
        return (0, "")
    snapshot = process_env_snapshot()
    if env_source is None:
        env_source = snapshot.values if snapshot is not None else os.environ

    # Resolve retention first so disabled configurations never probe the root.
    days_entry = by_key[_IDLE_CLEANUP_KEY]
    effective_days = 0
    if _IDLE_CLEANUP_KEY in flat:
        yaml_days = days_entry.coerce(flat[_IDLE_CLEANUP_KEY])
        if yaml_days.status is CoerceStatus.INVALID:
            return (0, "")
        if yaml_days.usable and isinstance(yaml_days.value, int) and not isinstance(yaml_days.value, bool):
            effective_days = yaml_days.value
    if days_entry.env and (raw_env_days := env_source.get(days_entry.env, "")):
        env_days = (days_entry.env_coerce or days_entry.coerce)(raw_env_days)
        if env_days.status is CoerceStatus.INVALID:
            return (0, "")
        if env_days.usable and isinstance(env_days.value, int) and not isinstance(env_days.value, bool):
            effective_days = env_days.value
    if effective_days <= 0:
        return (0, "")

    # Resolve session root (ENV outranks user YAML, but an invalid user YAML leaf still blocks).
    root_entry = by_key[_SESSION_ROOT_KEY]
    effective_root = ""
    if _SESSION_ROOT_KEY in flat:
        yaml_root = root_entry.coerce(flat[_SESSION_ROOT_KEY])
        if yaml_root.status is CoerceStatus.INVALID:
            return (0, "")
        if yaml_root.usable and isinstance(yaml_root.value, str):
            effective_root = yaml_root.value
    if root_entry.env and (raw_env_root := env_source.get(root_entry.env, "")):
        env_root = (root_entry.env_coerce or root_entry.coerce)(raw_env_root)
        if env_root.status is CoerceStatus.INVALID:
            return (0, "")
        if env_root.usable and isinstance(env_root.value, str):
            effective_root = env_root.value
    if effective_root.strip() and absolute_session_root(effective_root) is None:
        return effective_days, ""
    return effective_days, resolve_cleanup_sessions_target(effective_root)


def _cleanup_policy_projections(
    doc: Mapping[str, Any],
    by_key: Mapping[str, SettingSpec],
    known_keys: frozenset[str],
) -> tuple[IdleCleanupPolicy, IdleCleanupPolicy]:
    # Check both what the file enables on its own and the effects under this process's environment.
    return (
        _cleanup_policy_in_doc(doc, by_key, known_keys, env_source={}),
        _cleanup_policy_in_doc(doc, by_key, known_keys),
    )


def _cleanup_policy_changes(
    before: tuple[IdleCleanupPolicy, IdleCleanupPolicy],
    after: tuple[IdleCleanupPolicy, IdleCleanupPolicy],
) -> Iterator[tuple[str, IdleCleanupPolicy]]:
    for (old_days, old_target), (days, target) in zip(before, after, strict=True):
        if days <= 0:
            continue
        if not old_days or days < old_days:
            yield _IDLE_CLEANUP_KEY, (days, target)
        elif target != old_target:
            yield _SESSION_ROOT_KEY, (days, target)


def _matches_confirmed_target(target_sessions: str, confirmed_path: str) -> bool:
    if not confirmed_path or not target_sessions:
        return False
    # Compare frozen target strings without re-resolving confirmed_path so retargeting
    # an old path via symlink between confirmation and save cannot authorize the new target.
    return os.path.normcase(target_sessions) == os.path.normcase(confirmed_path)


def _normalize_confirmed_policies(confirmed: ConfirmedIdleCleanup | None) -> tuple[IdleCleanupPolicy, ...]:
    if confirmed is None:
        return ()
    if len(confirmed) == 2 and isinstance(confirmed[0], int) and isinstance(confirmed[1], str):
        return ((confirmed[0], confirmed[1]),)
    return tuple(
        (item[0], item[1])
        for item in confirmed
        if isinstance(item, tuple) and len(item) == 2 and isinstance(item[0], int) and isinstance(item[1], str)
    )


def _confirmed_cleanup_policy(target: IdleCleanupPolicy, confirmed: ConfirmedIdleCleanup | None) -> bool:
    if confirmed is None or target[0] <= 0 or not target[1]:
        return False
    return any(
        c_days > 0 and target[0] >= c_days and _matches_confirmed_target(target[1], c_target)
        for c_days, c_target in _normalize_confirmed_policies(confirmed)
    )


class ModelDefaultChanged(ValueError):
    """The editor no longer owns the durable model selection."""

    def __init__(self, current: str) -> None:
        super().__init__("The default model changed while editing.")
        self.current = current


def persist(
    updates: Mapping[str, Any],
    *,
    remove: Iterable[str] = (),
    lock_timeout: float = LOCK_TIMEOUT_SECONDS,
    confirmed_idle_cleanup: ConfirmedIdleCleanup | None = None,
    review_unavailable_cleanup: bool = False,
    expected_models: frozenset[str] | None = None,
) -> PersistResult:
    """Write dotted-key values into the user settings document, all or nothing.

    Validation happens first, against the same coercers the loader applies on
    the way back in, and one rejection keeps the entire batch out of the file:
    a partial write would leave the document describing a state no caller ever
    asked for. Clamped values are stored at their clamped canonical — the file
    holds what will be in effect, not what was typed. ``remove`` deletes keys;
    a batch of only removals is a legal write. Interactive callers can ask
    to acknowledge a change even when no usable cleanup target can be resolved.

    An unknown key or a runtime-only (``persist=False``) key raises instead of
    rejecting: both are our-code bugs no user input can produce, exactly like
    a bad pin.
    """
    specs = specs_by_field(Settings)
    by_key = {entry.key: entry for entry in specs.values()}
    removals = tuple(dict.fromkeys(remove))
    path = user_settings_path()

    unknown = sorted(key for key in {*updates, *removals} if key not in by_key)
    if unknown:
        msg = f"Unknown settings keys: {', '.join(unknown)}"
        raise TypeError(msg)
    runtime_only = sorted(key for key in {*updates, *removals} if not by_key[key].persist)
    if runtime_only:
        msg = f"Runtime-only settings keys cannot be persisted: {', '.join(runtime_only)}"
        raise TypeError(msg)

    written: dict[str, Any] = {}
    rejected: dict[str, Coerced] = {}
    for key, value in updates.items():
        entry = by_key[key]
        coerced = entry.coerce(value)
        if coerced.status is CoerceStatus.MISSING:
            # The unset spellings are real values for the fields that declare
            # them (``""`` is "no pinned profile"), same as for a pin — and
            # ``ENUM`` is the same exception, its domain being written in full.
            if kind_accepts(entry.kind, value) and entry.kind is not Kind.ENUM:
                written[key] = value
            else:
                rejected[key] = _kind_rejection(entry, value)
            continue
        if coerced.status is CoerceStatus.INVALID:
            rejected[key] = coerced
            continue
        written[key] = coerced.value

    if rejected:
        return PersistResult(written={}, rejected=rejected)
    if written or removals:
        known_keys = frozenset(by_key)
        blocked: dict[str, Coerced] = {}
        confirmation: list[IdleCleanupPolicy] = []

        touches_cleanup = not IDLE_CLEANUP_SETTING_KEYS.isdisjoint(written.keys() | set(removals))

        def policies(doc: dict[str, Any]) -> tuple[IdleCleanupPolicy, IdleCleanupPolicy]:
            return _cleanup_policy_projections(doc, by_key, known_keys)

        def _apply_guarded(doc: dict[str, Any]) -> dict[str, Any] | None:
            import copy

            if expected_models is not None:
                flat, _ = flatten_user_doc(doc, frozenset({MODEL_POINTER_KEY}))
                current = str(flat.get(MODEL_POINTER_KEY) or "").strip()
                if current not in expected_models:
                    raise ModelDefaultChanged(current)
            patched = apply_settings_patch(copy.deepcopy(doc), written, removals)
            before = policies(doc)
            normalized = project_yaml_write(patched)
            for reject_key, after in _cleanup_policy_changes(before, policies(normalized)):
                if after[1]:
                    if _confirmed_cleanup_policy(after, confirmed_idle_cleanup):
                        continue
                elif not review_unavailable_cleanup or after in _normalize_confirmed_policies(confirmed_idle_cleanup):
                    continue
                # An unrelated edit can retain the ambiguity that kept cleanup off.
                # Check exactly what a fresh read will see before allowing that write.
                if not touches_cleanup:
                    preserved = project_yaml_write(patched, preserve_duplicates=True)
                    if policies(preserved) == before:
                        return preserved
                blocked[reject_key] = invalid(written.get(reject_key), CoerceReason.IDLE_CLEANUP_CONFIRMATION_REQUIRED)
                confirmation.append(after)
            return None if blocked else normalized

        def record_selection() -> None:
            if MODEL_POINTER_KEY in written or MODEL_POINTER_KEY in removals:
                remember_file_model(str(written.get(MODEL_POINTER_KEY, "")))

        update_yaml_doc(
            path,
            _apply_guarded,
            lock_timeout=lock_timeout,
            committed=record_selection,
        )
        if blocked:
            return PersistResult(written={}, rejected=blocked, cleanup_confirmation=tuple(dict.fromkeys(confirmation)))
    return PersistResult(written=written, rejected={})


def _kind_rejection(entry: SettingSpec, value: Any) -> Coerced:
    """Word the refusal of a value whose type no coercer had a verdict for."""
    if entry.kind is Kind.ENUM:
        choices = entry.choices if isinstance(entry.choices, tuple) else ()
        return invalid(value, CoerceReason.NOT_A_CHOICE, choices=choices)
    return invalid(value, _KIND_REASONS[entry.kind])
