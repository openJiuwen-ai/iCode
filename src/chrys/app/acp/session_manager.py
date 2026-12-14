# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ACP session ownership for Chrys."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import tempfile
import threading
import uuid
from collections import Counter
from collections.abc import AsyncGenerator, Awaitable, Callable, Coroutine, Sequence
from copy import deepcopy
from dataclasses import asdict, dataclass, field, is_dataclass, replace
from pathlib import Path
from typing import Any, Final, TypeGuard, TypeVar, cast
from weakref import WeakValueDictionary

from acp import schema as acp_schema

from chrys.app.acp.errors import _MAX_MESSAGE_CHARS, fits_message
from chrys.app.acp.hook_confirmations import AcpSessionHookConfirmations
from chrys.app.acp.json_values import (
    PROFILE_ID_KEY_PREFIX,
    JsonValue,
    decode_wire_profile_id,
    json_text,
    json_text_prefix,
    json_text_suffix,
    to_json_object,
    wire_profile_id,
)
from chrys.app.features.session_title.updater import SessionTitleUpdater
from chrys.app.workspace_commands import (
    ACP_ALREADY_IN_WORKSPACE,
    ACP_CREATED_AND_MOVED,
    ACP_CURRENT_DELETED_LIST_ENTRY,
    ACP_CURRENT_LIST_ENTRY,
    ACP_CURRENT_UNSPECIFIED,
    ACP_LIST_ENTRY,
    ACP_LIST_FOOTER,
    ACP_MOVED,
    ACP_MOVED_TO_UNSPECIFIED,
    ACP_MOVED_WITH_HISTORY,
    ACP_OPEN_PRIMARY_IN_EDITOR,
    ADD_REFERENCE_FOLDERS_HINT,
    WORKSPACE_CREATED,
    WORKSPACE_UPDATE_FAILED,
    WorkspaceCommand,
    WorkspaceCommandReply,
    find_workspace_by_name,
    manage_workspace,
    workspace_change,
)
from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.config.context import EvalContext
from chrys.foundation.config.errors import ConfigValueError
from chrys.foundation.config.process_settings import reattribute_command_line, route_restart_settings
from chrys.foundation.config.runtime_pointer import (
    MODEL_POINTER_ENV,
    MODEL_POINTER_KEY,
    SessionDefaultModel,
    model_selection_revision,
    set_model_pointer,
)
from chrys.foundation.config.settings_store import LoadedSettings, load_settings, persist
from chrys.foundation.config.spec import SettingOrigin, Source
from chrys.foundation.config.user_settings import flatten_user_doc, user_settings_path
from chrys.foundation.config.warnings import settings_warning_events
from chrys.foundation.config.yaml_store import read_yaml_doc
from chrys.foundation.errors.display import with_display_hint
from chrys.foundation.events.types import (
    AgentLoadFailed,
    AgentProfileSwitch,
    ApprovalModeUpdated,
    Error,
    Event,
    InvocationAbortRequested,
    InvocationRetryRequested,
    ModelProfileSwitched,
    ProfileSwitched,
    RollbackResult,
    SessionTransitionResult,
    SetApprovalMode,
    SetModelProfile,
    SettingsReload,
    SettingsReloaded,
    SleepSkip,
    UserInject,
    UserRollback,
    Warning,
    WorkspaceChange,
    WorkspaceOperation,
    WorkspaceUpdated,
)
from chrys.foundation.i18n import DisplayPath
from chrys.foundation.i18n.formatting import format_message
from chrys.foundation.i18n.messages import MessageRef
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workspace import (
    WorkingDir,
    Workspace,
    WorkspaceConfirmation,
    same_directory,
)
from chrys.foundation.text.yaml_io import dump_yaml
from chrys.foundation.util.abandonable import run_abandonable
from chrys.foundation.util.once_close import finish_close
from chrys.foundation.util.session_ids import SESSION_SHORT_ID_LEN, session_short_id
from chrys.orchestration.engine.workspaces import registry_unreadable_warning
from chrys.orchestration.session_host import (
    WORKSPACE_WARNING_CODES,
    ChrysSessionHost,
    HeadlessRunError,
    agent_profile_not_found,
    collect_workspace_warnings,
)
from chrys.service.approval.policy import ApprovalMode
from chrys.service.mcp.adapter import MCPAdapter
from chrys.service.mutations.types import RestoreOutcome, exclusion_reason_label
from chrys.service.profiles.agents.loader import AgentProfileLoadError, is_filename_safe_profile_name
from chrys.service.profiles.agents.loader import load_profile_from_yaml as load_agent_profile_from_yaml
from chrys.service.profiles.agents.loader import read_profile_dir as read_agent_profile_dir
from chrys.service.profiles.agents.registry import AgentProfileRegistry
from chrys.service.profiles.agents.schema import AgentProfile, MCPServerConfig
from chrys.service.profiles.agents.serializer import delete_profile as delete_agent_profile
from chrys.service.profiles.agents.serializer import profile_directory_lock
from chrys.service.profiles.agents.serializer import profile_to_dict as agent_profile_to_dict
from chrys.service.profiles.agents.serializer import stored_profile_name as stored_agent_profile_name
from chrys.service.profiles.diagnostics import (
    ProfileMissFacts,
    profile_miss_facts,
    profile_miss_sentence,
    selectable_model_labels,
)
from chrys.service.profiles.file_scan import ProfileDirScan, unreadable_notes
from chrys.service.profiles.models.loader import load_profile_from_yaml as load_model_profile_from_yaml
from chrys.service.profiles.models.loader import read_profile_dir as read_model_profile_dir
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import ModelProfile
from chrys.service.profiles.models.serializer import delete_profile as delete_model_profile
from chrys.service.profiles.models.serializer import save_profile as save_model_profile
from chrys.service.state.store import (
    ChatSessionMeta,
    JsonFileStateStore,
    SessionTranscript,
    StateStore,
    store_workspace_snapshot,
)
from chrys.service.tools.names import chrys_reserved_tool_names
from chrys.service.trajectory.state import TurnRecord
from chrys.service.workspaces.paths import (
    NAMED_PRIMARY_MISSING,
    MissingWorkspacePrimary,
    resolve_workspace_directory,
)
from chrys.service.workspaces.registry import (
    UNSPECIFIED,
    RegistrySnapshot,
    WorkspaceRegistry,
    WorkspaceRegistryError,
    is_unspecified_workspace_name,
    retry_workspace_write,
)

logger = logging.getLogger(__name__)

_RuntimeEventT = TypeVar("_RuntimeEventT", bound=Event)


@dataclass(frozen=True)
class AcpConfigOption:
    """One supported config key, under all three of the names it answers to.

    The wire protocol's logical name predates the settings document and the
    ``CHRYS_*`` aliases predate both, so requests may arrive in either
    spelling; the setting key is where the value actually lives.
    """

    logical_key: str
    """Wire-protocol name, e.g. ``theme``."""

    setting_key: str
    """Dotted settings-document key, e.g. ``ui.theme``."""

    env_alias: str
    """Legacy ``CHRYS_*`` spelling — accepted on input, echoed as ``envKey``."""


_SUPPORTED_CONFIG_OPTIONS: tuple[AcpConfigOption, ...] = (
    AcpConfigOption("default_agent", "agent.default_profile", "CHRYS_DEFAULT_AGENT"),
    AcpConfigOption("model_profile", "model.profile.active", "CHRYS_MODEL_PROFILE"),
    AcpConfigOption("approval_judge_model_profile", "model.role.approval_judge", "CHRYS_MODEL_PROFILE_APPROVAL_JUDGE"),
    AcpConfigOption("default_approval_mode", "approval.default_mode", "CHRYS_DEFAULT_APPROVAL_MODE"),
    AcpConfigOption("approval_allow_git_writes", "approval.allow_git_writes", "CHRYS_APPROVAL_ALLOW_GIT_WRITES"),
    AcpConfigOption("approval_auto_review", "approval.auto_review", "CHRYS_APPROVAL_AUTO_REVIEW"),
    AcpConfigOption("theme", "ui.theme", "CHRYS_THEME"),
    AcpConfigOption("rollback_snapshots_keep", "rollback.snapshots_keep", "CHRYS_ROLLBACK_SNAPSHOTS_KEEP"),
)
_MODEL_PROFILE_CONFIG_KEYS = frozenset({"model_profile", "approval_judge_model_profile"})


class AcpSessionError(RuntimeError):
    """Raised when an ACP session request cannot be fulfilled."""

    def __init__(
        self,
        message: str,
        *,
        display_message: MessageRef | None = None,
        short_message: str | None = None,
    ) -> None:
        self.display_message = display_message
        # What a JSON-RPC ``message`` should show when ``message`` itself is too
        # long to survive truncation; ``None`` means "use ``message``".
        self.short_message = short_message
        super().__init__(message)


_SELECTOR_SHOWN = 80
"""How many wire characters of the selector a compact summary keeps.

The tail of the sentence is user input and the reason after it is not, so the
selector is what gets shortened when the whole sentence cannot be sent.  Wire
characters, not code points: an unpaired surrogate is spelled ``\\udcXX`` and
costs six, so code points would hand the cut a budget the wire never had.
"""


def _wire_len(text: str) -> int:
    """How many characters *text* costs once ``json_text`` has spelled it for the wire.

    The 500-character budget is spent on the escaped text, so a length counted in
    code points would overstate the room left and the cut it allows lands on the
    parse reason.
    """
    return len(json_text(text))


def _shown_selector(folded: str) -> str:
    """*folded*, cut to ``_SELECTOR_SHOWN`` wire characters with an ellipsis marking the cut."""
    return json_text_prefix(folded, _SELECTOR_SHOWN)


def _reason_tail(note: str, room: int) -> str:
    """The longest end of *note* that fits *room* wire characters, ellipsis excluded.

    A note reads ``<path> (<reason>)``, so the end is where the reason is: keeping
    the end of an over-long note is what keeps the part the reader cannot guess.
    """
    return json_text_suffix(note, room) if room > 0 else ""


def _tail_note(ordered: Sequence[str], budget: int) -> tuple[str, ...]:
    """The tail of the first note and a count of the rest, or ``()`` when nothing fits.

    The reason sits at the end of a note, so the tail is what a reader can act on.  The
    count is paid for out of the same budget rather than dropped: a list that stops
    without it reads as complete, which is the reading this short form exists to avoid.
    """
    omitted = len(ordered) - 1
    marker = f"(+{omitted} more)" if omitted else ""
    reserved = _wire_len(marker) + (2 if marker else 0)
    tail = _reason_tail(ordered[0], budget - _wire_len("…") - reserved)
    if not tail:
        return ()
    return ("…" + tail, marker) if marker else ("…" + tail,)


def _partial_sentence(ordered: Sequence[str], budget: int, base: str, shown: str, kind: str) -> str:
    """:func:`_tail_note`'s rendering, for both places a whole note cannot be shown."""
    unreadable = _tail_note(ordered, budget)
    return _fitted(
        profile_miss_sentence(
            ProfileMissFacts(selector=shown, available=(), unreadable=unreadable), base=base, include_available=False
        ),
        kind,
    )


def _fitted(sentence: str, kind: str) -> str:
    """*sentence* when the wire shows it whole, else the shortest form that still names the miss.

    The branches that build *sentence* already reserve the room, so with the two
    ``kind`` literals this is a net rather than a path.  The fallback is cut with the
    same wire measure anyway: a net that overruns the budget is itself cut, which is
    the outcome it exists to stop.
    """
    if fits_message(sentence):
        return sentence
    return json_text_prefix(f'{kind} not found: "…".', _MAX_MESSAGE_CHARS, ellipsis="")


def _compact_profile_miss(kind: str, selector: str, scan: ProfileDirScan[Any] | None) -> str:
    """The one-line form used only when the full sentence cannot fit.

    The available list is what a 500-character cut removes first, so it is dropped
    here and the parse reason — which the user cannot influence — keeps the space.
    File names are reduced to their base name for the same reason, and the reason
    is what survives when even one note is too long to keep whole.

    Every budget here is counted in wire characters (:func:`_wire_len`), because
    that is the text the cut sees; counting code points spends room the message
    does not have.  Everything is rendered through :func:`profile_miss_sentence` so
    a name that carries a control character or a Unicode line break still cannot
    break the message, exactly as in the full sentence.
    """
    folded = " ".join(selector.split())
    shown = _shown_selector(folded)
    # Quoted so ``profile_miss_sentence``'s ``base.rstrip(".")`` cannot eat a period
    # the user typed: ``"ghost."`` and ``"ghost"`` must not read as the same selector.
    base = f'{kind} not found: "{shown}"'
    bare = profile_miss_sentence(
        ProfileMissFacts(selector=shown, available=(), unreadable=()), base=base, include_available=False
    )
    notes = unreadable_notes(scan, basenames=True) if scan is not None else None
    if notes is None or not notes.values:
        return _fitted(bare, kind)
    # A parse reason is the one that explains a file the reader expected to work, so
    # it is kept first when the budget cannot hold every note.
    ordered = sorted((str(note) for note in notes.values), key=lambda text: (0 if "Invalid YAML" in text else 1, text))
    head = f"{base}. Could not read these profile files: "
    budget = _MAX_MESSAGE_CHARS - _wire_len(head) - 1
    if _wire_len(ordered[0]) > budget:
        # The note carrying the parse reason does not fit whole. Filling the budget with
        # the smaller notes would answer with a file that explains less, and the sort put
        # this one first for exactly that reason, so its tail is what survives — the
        # reason sits at the end of a note.
        return _partial_sentence(ordered, budget, base, shown, kind)
    kept: list[str] = []
    used = 0
    for text in ordered:
        cost = _wire_len(text) + (2 if kept else 0)
        if used + cost <= budget:
            kept.append(text)
            used += cost
    if kept:
        omitted = len(ordered) - len(kept)
        while omitted and kept:
            # Spelled as one more note so the reader knows the list is partial.  The room is
            # whatever the fill left over; when that is not enough the last note is given
            # back instead — never the marker, because a list that stops without it reads
            # as complete, which is the reading this short form exists to avoid.
            crowded = f"(+{omitted} more)"
            if used + _wire_len(crowded) + 2 <= budget:
                kept.append(crowded)
                break
            # The popped note's own separation was charged only if something preceded it,
            # so read ``kept`` after the pop: an empty list means it went first, unseparated.
            used -= _wire_len(kept.pop()) + (2 if kept else 0)
            omitted += 1
    if kept:
        return _fitted(
            profile_miss_sentence(
                ProfileMissFacts(selector=shown, available=(), unreadable=tuple(kept)),
                base=base,
                include_available=False,
            ),
            kind,
        )
    # Every note the fill kept had to go back to pay for the marker, so nothing is left
    # to show whole: the first reason's tail stands in, with the count beside it.
    return _partial_sentence(ordered, budget, base, shown, kind)


def _agent_profile_not_found(name: str, registry: AgentProfileRegistry) -> AcpSessionError:
    """Share the CLI's diagnostic: name any unreadable file beside the available list.

    The wire path still sends ``str(exc)`` via ``invalid_params``; carrying the
    formatted text means an ACP client finally sees the path and parse reason.  A
    short form is built only when that sentence cannot survive the one-line cut,
    because the available list it drops is the only hint a typo gets.
    """
    error = agent_profile_not_found(json_text(name), registry)
    user_dir = registry.user_directory
    # A second directory read, on purpose: `agent_profile_not_found` already scanned
    # the directory, but this is the error path — one extra listing buys a short form
    # without reshaping the shared host assembly (and the tests that pin its wording).
    scan = read_agent_profile_dir(user_dir) if user_dir is not None else None
    full = error.args[0]
    short = None if fits_message(full) else _compact_profile_miss("Agent profile", name, scan)
    return AcpSessionError(full, display_message=error.display_message, short_message=short)


def _model_profile_not_found(profile_id: str, registry: ModelProfileRegistry) -> AcpSessionError:
    """The error both ACP model lookups raise, naming a corrupt file and its reason.

    A file with a YAML error and an id nobody registered both read as "not
    found", so the directory is re-read to tell the two apart.  The long
    sentence carries everything for ``data["details"]``; the compact one is only
    built when the long one would be cut, and then the parse reason keeps the
    space the available list would have spent.
    """
    user_dir = registry.user_directory
    scan = read_model_profile_dir(user_dir) if user_dir is not None else None
    # Browsers and Windows serializers turn a long id into a paragraph: it then carries
    # line breaks into a message that is one line. Collapse them before the budget is
    # spent, so the parse reason and the file names are not what the 500-character cut
    # removes.
    selector = " ".join(profile_id.split())
    facts = profile_miss_facts(selector, selectable_model_labels(registry.list_profiles()), scan)
    base = f'Model profile not found: "{selector}"'
    long = profile_miss_sentence(facts, base=base, available_label="Available model profiles")
    short = None if fits_message(long) else _compact_profile_miss("Model profile", selector, scan)
    return AcpSessionError(long, short_message=short)


class _WorkspaceChangeError(AcpSessionError):
    def __init__(self, error: Error | Warning) -> None:
        super().__init__(_english_error_with_hint(error, fallback="Workspace update failed."))
        self.error = error


FULL_RELOAD_BUDGET_SECONDS: Final = 300.0
"""How long a full reload may take, starting before the wait for the session's mutation lock."""


@dataclass
class ManagedSession:
    """One active Chrys session exposed over ACP."""

    session_id: str
    cwd: str
    profile_name: str
    host: ChrysSessionHost
    # Per-session auto-title generator; the bridge forwards its
    # ``SessionTitleUpdated`` events as ACP ``session_info_update``.
    title_updater: SessionTitleUpdater | None = None
    # Shows the session's hook confirmations to the client; set by the server as the session is set up,
    # closed with the session whatever else its shutdown runs into.
    hook_confirmations: AcpSessionHookConfirmations | None = None
    # Serializes runtime-control mutations (model/workspace/profile/settings) so
    # two concurrent requests on one session can't each resolve from the other's
    # completion event — ``_await_runtime_mutation_locked`` correlates only by session id
    # and result type, which is ambiguous under overlap.
    mutation_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # Prompts serialize per session, not process-wide. Lifecycle operations
    # acquire this lock before shutdown so a host cannot be torn down while a
    # prompt is still draining its terminal events.
    prompt_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # Turns admitted or waiting for the lock above. The lock alone cannot tell
    # the two apart from the outside: ``locked()`` reads False between a release
    # and the next waiter's acquisition, and again while a waiter is queued, so
    # a turn admitted exclusively has to be counted, not inferred.
    _turns_reserved: int = 0
    # Counts every cancel requested for the session: a prompt reads it before
    # its turn starts, since the host drops a cancel sent before then.
    cancels_requested: int = 0
    # Set by Stop while a workspace command can still abandon its uncommitted work.
    workspace_stop: asyncio.Event | None = None
    # Directory prechecks run before mutation_lock and may overlap each other.
    workspace_preflight_stops: set[asyncio.Event] = field(default_factory=set)
    # Latest workspace identity the user saw under each name in this conversation.
    shown_workspaces: dict[str, Workspace] = field(default_factory=dict)
    closing: bool = False
    close_task: asyncio.Task[None] | None = None
    delete_requested: bool = False
    delete_error: Exception | None = None
    # The messages each answer segment of the last turn went out as, live
    # (``AcpEventBridge.answer_message_ids``) or replayed: a bare retry that
    # drops a segment from history to ask for it again tells the client to
    # drop its messages.
    answer_message_ids: dict[str, tuple[str, ...]] = field(default_factory=dict)

    @property
    def turns_reserved(self) -> bool:
        """Whether a turn is running or already admitted to run.

        A turn waiting for ``prompt_lock`` counts: another request admitted now
        would queue behind it, run after it, and be answered long after its
        caller gave up.
        """
        return self._turns_reserved > 0

    def reserve_turn(self) -> bool:
        """Admit one turn under this session, refusing a second.

        The whole point is to be the first thing a caller does: the check and
        the reservation are one step, so no caller can act on a reading that
        another request invalidates before it acts.
        """
        if self._turns_reserved:
            return False
        self._turns_reserved += 1
        return True

    def release_turn(self) -> None:
        """Give up a reservation taken by :meth:`reserve_turn`."""
        self._turns_reserved = max(0, self._turns_reserved - 1)

    def begin_close(self) -> None:
        self.closing = True
        for stop in self.workspace_preflight_stops:
            stop.set()
        if self.workspace_stop is not None:
            self.workspace_stop.set()

    def remember_workspace(self, workspace: Workspace | None) -> None:
        if workspace is not None:
            self.shown_workspaces[workspace.name.casefold()] = workspace

    def remember_workspace_receipt(self, workspace: Workspace | None, event: Error | Warning) -> None:
        """A saved change can be visible even if applying it to the runtime failed."""
        if workspace is None or event.code != "workspace_membership_saved_open_failed" or event.display_message is None:
            return
        name = dict(event.display_message.args).get("target")
        if isinstance(name, str):
            self.remember_workspace(replace(workspace, name=name))

    async def close_hook_confirmations(self) -> None:
        """Claim the adapter before awaiting so release and shutdown close it once."""
        adapter, self.hook_confirmations = self.hook_confirmations, None
        if adapter is not None:
            await adapter.close()

    async def shutdown(self) -> None:
        """Drain the host before its last possible title task, closing confirmations on every exit."""
        try:
            await self.host.shutdown()
        finally:
            try:
                if self.title_updater is not None:
                    await self.title_updater.shutdown()
            finally:
                await self.close_hook_confirmations()


@dataclass
class ManagedLoadResult:
    """Result of an ACP session load request."""

    session: ManagedSession
    reused_existing: bool
    recovered_from_sidecar: bool = False


class AcpSessionManager:
    """Own active Chrys hosts for one ACP process."""

    def __init__(
        self,
        *,
        loaded_settings: LoadedSettings,
        profile_name: str,
        approval_mode: ApprovalMode,
        process_cwd: str | None,
        state_store: StateStore | None = None,
        agent_registry: AgentProfileRegistry | None = None,
        model_registry: ModelProfileRegistry | None = None,
        on_successful_turn: Callable[[], None] | None = None,
    ) -> None:
        self._loaded_settings = loaded_settings
        self._profile_name = profile_name
        self._approval_mode = approval_mode
        self._process_cwd = _resolve_dir(process_cwd) if process_cwd is not None else None
        self._state_store = state_store or JsonFileStateStore()
        self._agent_registry = agent_registry or AgentProfileRegistry()
        self._model_registry = model_registry or ModelProfileRegistry()
        self._on_successful_turn = on_successful_turn
        # Whether the client answers a failed sub-agent's Retry/Abort, as its
        # handshake declares; sessions created afterwards follow it.
        self.pause_failed_sub_agents = False
        self._sessions: dict[str, ManagedSession] = {}
        self.release_waits: Callable[[ManagedSession], Coroutine[Any, Any, None]] = self._release_waits
        self.clear_cancellation_state: Callable[[str], None] = lambda _session_id: None
        # Order cold loads, closes and archive deletion for a persisted ID.
        # Full IDs and their short forms must share the same lock.
        self._saved_session_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self._delete_claims: dict[str, ManagedSession | None] = {}
        # Serialize fresh starts while they derive settings and open a host.
        self._lock = asyncio.Lock()
        # Guards the whole global-settings transaction — document write, model
        # pointer, published base settings — so the three can never disagree.
        # A thread lock, not an asyncio one: these run under
        # ``asyncio.to_thread`` because they touch the settings file, so two
        # config requests genuinely execute them in parallel. Reentrant because
        # the refresh takes it for its own callers as well as inside a write.
        self._global_settings_lock = threading.RLock()

    @property
    def state_store(self) -> StateStore:
        """State store used for ACP session operations."""
        return self._state_store

    @property
    def process_cwd(self) -> str | None:
        """Default cwd supplied by ``chrys acp --workdir``, if any."""
        return self._process_cwd

    def load_registries(self) -> None:
        """Load profile registries once for this ACP process."""
        # Re-read the directory each registry already owns.  ``load_all()`` with no
        # argument falls back to the host default directory and overwrites
        # ``user_directory``, so a directory holding only unreadable files would lose
        # the path the diagnostic needs to name — and a registry an embedder built on
        # another directory would lose every file it had.
        if not self._agent_registry.list_names():
            self._agent_registry.load_all(self._agent_registry.user_directory)
        if not self._model_registry.list_ids():
            self._model_registry.load_all(self._model_registry.user_directory)

    def list_agent_profiles(self) -> list[dict[str, object]]:
        """Return available agent profile summaries."""
        self.load_registries()
        return [
            _agent_profile_info(profile, builtin=self._agent_registry.is_builtin(profile.name))
            for profile in self._agent_registry.list_profiles(include_sub_agent_only=True)
        ]

    def read_agent_profile(self, name: str) -> dict[str, JsonValue]:
        """Return one agent profile as JSON-like data with launch secrets masked."""
        self.load_registries()
        profile = self._agent_registry.resolve_selector(name)
        if profile is None:
            raise _agent_profile_not_found(name, self._agent_registry)
        data = jsonable_dataclass(profile)
        if profile.acp is None:
            data.pop("acp", None)
        # Web patches distinguish absence from explicit null. Use their profile
        # representation so the editable ACP payload round-trips that contract.
        serialized_tools = agent_profile_to_dict(profile).get("tools", {})
        for key in ("web_search", "web_fetch"):
            data["tools"].pop(key, None)
            if key in serialized_tools:
                data["tools"][key] = serialized_tools[key]
        # Free-form YAML (``metadata``, web provider ``request``/``auth``) keeps
        # the dates and sets the parser made; the reply must be plain JSON.
        model_data = data.get("model")
        if isinstance(model_data, dict):
            raw_model_id = model_data.get("profile_id")
            if isinstance(raw_model_id, str) and raw_model_id:
                model_data["profile_id"] = wire_profile_id(raw_model_id)
        return to_json_object(_redact_agent_profile_secrets(data))

    @staticmethod
    def _stored_agent_profile_name(name: str) -> str | None:
        """Read disk ownership without trusting the process's cached registry."""
        try:
            return stored_agent_profile_name(name)
        except AgentProfileLoadError as err:
            msg = f"Cannot verify ownership of agent profile file for {name!r}; refusing to modify it. {err}"
            raise AcpSessionError(msg) from err

    @staticmethod
    def _require_agent_profile_file_owner(name: str, stored_name: str | None) -> None:
        """Reject mutations through a filename that currently belongs to another profile."""
        if stored_name is not None and stored_name != name:
            msg = f"Agent profile file for {name!r} belongs to {stored_name!r}; refusing to modify it."
            raise AcpSessionError(msg)

    def write_agent_profile(self, data: dict[str, object]) -> dict[str, object]:
        """Validate and persist an agent profile.

        Masked MCP and ACP values (``"***"``) coming back from a prior read
        are restored from the stored profile so a round-trip never destroys
        real secrets.
        """
        if not data.get("name"):
            msg = "Agent profile name is required."
            raise AcpSessionError(msg)
        self.load_registries()
        with profile_directory_lock(_agent_profile_directory()):
            return self._write_agent_profile_locked(data)

    def _write_agent_profile_locked(self, data: dict[str, object]) -> dict[str, object]:
        profile_data = dict(data)
        profile_data["name"] = _safe_profile_file_stem(profile_data["name"], field_name="agent profile name")
        name = str(profile_data["name"])
        self._require_agent_profile_file_owner(name, self._stored_agent_profile_name(name))
        profile_data.setdefault("id", uuid.uuid4().hex[:12])
        existing = self._agent_registry.get(str(profile_data["name"]))
        ambiguous_identity = False
        if existing is None:
            # ``AgentProfile.id`` is the identity that survives renames: a
            # read → rename → write round-trip keeps the stored id while the
            # name lookup misses, yet the payload's masked values still refer
            # to that stored profile's secrets. Restore from the id match so
            # a rename never persists literal ``"***"`` over real secrets.
            profile_id = profile_data.get("id")
            matches = [
                candidate
                for candidate in self._agent_registry.list_profiles(include_sub_agent_only=True)
                if profile_id and candidate.id == profile_id
            ]
            if len(matches) == 1:
                existing = matches[0]
            elif matches:
                # Twin profiles sharing an id (this CRUD's rename keeps the
                # old file, so copies are reachable): a masked read happened
                # but there is no single source of truth — fail closed and
                # make the caller re-enter the secrets instead of guessing.
                ambiguous_identity = True
        acp_restoration = _AcpMaskRestoration(args_were_masked=ambiguous_identity)
        mcp_restoration = _McpMaskRestoration()
        if existing is not None:
            mcp_restoration = _restore_masked_mcp_secrets(profile_data, existing)
            acp_restoration = _restore_masked_acp_secrets(profile_data, existing)
        _reject_unresolved_masked_mcp_secrets(profile_data, restoration=mcp_restoration)
        _reject_unresolved_masked_acp_secrets(profile_data, restoration=acp_restoration)
        raw_model = profile_data.get("model")
        if isinstance(raw_model, dict):
            model_data = dict(raw_model)
            raw_model_id = model_data.get("profile_id")
            if isinstance(raw_model_id, str):
                stripped_model_id = raw_model_id.strip()
                if stripped_model_id:
                    model_data["profile_id"] = self._resolve_model_profile_id(stripped_model_id)
            profile_data["model"] = model_data
        profile = _agent_profile_from_data(profile_data)
        profile.name = _safe_profile_file_stem(profile.name, field_name="agent profile name")
        ignored_fields: list[str] = []
        if template := self._agent_registry.get_builtin_template(profile.name):
            if "instructions" in profile_data and profile.instructions != template.instructions:
                ignored_fields.append("instructions")
            compaction = profile_data.get("compaction")
            if (
                isinstance(compaction, dict)
                and "last_words_template" in compaction
                and profile.compaction.last_words_template != template.compaction.last_words_template
            ):
                ignored_fields.append("compaction.last_words_template")
        self._agent_registry.enforce_builtin_prompts(profile)
        path = self._agent_registry.save(profile, user_dir=_agent_profile_directory())
        self._agent_registry.register(profile)
        return {
            "profile": _agent_profile_info(profile, builtin=self._agent_registry.is_builtin(profile.name)),
            "path": str(path),
            **({"ignored_fields": ignored_fields} if ignored_fields else {}),
        }

    def delete_agent_profile(self, name: str) -> dict[str, object]:
        """Delete a user agent profile from disk and registry."""
        self.load_registries()
        with profile_directory_lock(_agent_profile_directory()):
            return self._delete_agent_profile_locked(name)

    def _delete_agent_profile_locked(self, name: str) -> dict[str, object]:
        name = _safe_profile_file_stem(name, field_name="agent profile name")
        if self._agent_registry.is_builtin(name):
            msg = f"Built-in agent profiles cannot be deleted; reset {name!r} instead."
            raise AcpSessionError(msg)
        if self._agent_registry.get(name) is None and (
            builtin_name := self._agent_registry.resolve_builtin_filename(name)
        ):
            # No registered profile owns this spelling, but its filename may
            # address a built-in's shadow on a case-insensitive filesystem.
            msg = f"Built-in agent profiles cannot be deleted; reset {builtin_name!r} instead."
            raise AcpSessionError(msg)
        stored_name = self._stored_agent_profile_name(name)
        self._require_agent_profile_file_owner(name, stored_name)
        if stored_name is None:
            return {"name": name, "deleted": False}
        if self._agent_registry.get(name) is not None:
            # Removal also saves changed user parents. Check the entire write
            # set before deleting the child or changing any registry entries.
            for parent in self._agent_registry.profiles_referencing(name):
                if not self._agent_registry.is_builtin(parent.name):
                    parent_owner = self._stored_agent_profile_name(parent.name)
                    if parent_owner is None:
                        # Do not recreate stale parents: multiple absent paths
                        # can alias each other once cascade starts saving them.
                        msg = (
                            f"Parent agent profile file for {parent.name!r} is missing; "
                            "refusing to recreate it during deletion."
                        )
                        raise AcpSessionError(msg)
                    self._require_agent_profile_file_owner(parent.name, parent_owner)
        deleted = delete_agent_profile(name)
        if deleted:
            self._agent_registry.remove(name)
        return {"name": name, "deleted": deleted}

    def reset_agent_profile(self, name: str) -> dict[str, object]:
        """Reset a built-in agent while retaining Skills, MCP, Memory, and Extensions settings."""
        self.load_registries()
        with profile_directory_lock(_agent_profile_directory()):
            return self._reset_agent_profile_locked(name)

    def _reset_agent_profile_locked(self, name: str) -> dict[str, object]:
        name = _safe_profile_file_stem(name, field_name="agent profile name")
        current = self._agent_registry.get(name)
        template = self._agent_registry.get_builtin_template(name)
        if current is None or template is None:
            msg = f"Built-in agent profile not found: {name}"
            raise AcpSessionError(msg)
        stored_name = self._stored_agent_profile_name(name)
        if stored_name == name:
            self._agent_registry.migrate_builtin_prompts(_agent_profile_directory())
        reset = self._agent_registry.build_builtin_reset(name, preserve_from=current)
        if _agent_profile_reset_comparison_dict(reset) == _agent_profile_reset_comparison_dict(template):
            changed = reset != current
            # Only the actual owner may remove the file. A known twin is
            # preserved; unreadable ownership already raised before this point.
            if stored_name == name:
                changed = delete_agent_profile(name) or changed
        else:
            changed = reset != current
            if changed:
                self._require_agent_profile_file_owner(name, stored_name)
                self._agent_registry.save(reset, user_dir=_agent_profile_directory())
        if changed:
            self._agent_registry.register(reset)
        return {
            "profile": _agent_profile_info(reset, builtin=True),
            "changed": changed,
        }

    def list_model_profiles(self) -> list[dict[str, object]]:
        """Return available model profile summaries."""
        self.load_registries()
        return [_model_profile_info(profile) for profile in self._model_registry.list_profiles()]

    def _resolve_model_profile_id(self, profile_id: str) -> str:
        matches = [p.id for p in self._model_registry.list_profiles() if wire_profile_id(p.id) == profile_id]
        if len(matches) > 1:
            raise AcpSessionError(f"Ambiguous model profile id: {json_text(profile_id)}")
        if len(matches) == 1:
            return matches[0]
        if profile_id.startswith(PROFILE_ID_KEY_PREFIX):
            try:
                return decode_wire_profile_id(profile_id)
            except ValueError as exc:
                raise AcpSessionError(str(exc)) from exc
        return profile_id

    def _resolve_config_model_profile_value(self, value: str) -> str:
        self.load_registries()
        if value.startswith(PROFILE_ID_KEY_PREFIX):
            try:
                decoded = decode_wire_profile_id(value)
            except ValueError as exc:
                raise AcpSessionError(str(exc)) from exc
            matches = [p.id for p in self._model_registry.list_profiles() if wire_profile_id(p.id) == value]
            if len(matches) > 1:
                raise AcpSessionError(f"Ambiguous model profile id: {json_text(value)}")
            return matches[0] if len(matches) == 1 else decoded
        matches = [p.id for p in self._model_registry.list_profiles() if wire_profile_id(p.id) == value]
        if len(matches) > 1:
            raise AcpSessionError(f"Ambiguous model profile id: {json_text(value)}")
        return matches[0] if len(matches) == 1 else value

    def get_model_profile(self, profile_id: str) -> ModelProfile:
        """Look up the saved profile used by ACP reads and credential restoration."""
        if not isinstance(profile_id, str):
            msg = "model profile id must be a string."
            raise AcpSessionError(msg)
        if not self._model_registry.list_ids():
            # Same reason as ``load_registries``: keep the directory this registry
            # owns instead of silently adopting the host default.
            self._model_registry.load_all(self._model_registry.user_directory)
        resolved_id = self._resolve_model_profile_id(profile_id)
        profile = self._model_registry.get(resolved_id)
        if profile is None:
            raise _model_profile_not_found(profile_id, self._model_registry)
        return profile

    def read_model_profile(self, profile_id: str) -> dict[str, object]:
        """Return one model profile as JSON-like data without secrets."""
        data = jsonable_dataclass(self.get_model_profile(profile_id))
        data["id"] = wire_profile_id(str(data["id"]))
        data["api_key"] = "***" if data.get("api_key") else ""
        # NOTE: only api_key is masked. ``http_headers`` and ``chat_options`` are
        # JSON strings that can also carry auth (e.g. an Authorization header or a
        # provider token) and are returned verbatim to the ACP client. Accepted
        # for now — ACP is a same-user local process — but if this surface is ever
        # exposed to a less-trusted client, mask/redact these too (and add the
        # unresolved-mask write rejection used for MCP secrets).
        return data

    def write_model_profile(self, data: dict[str, object]) -> dict[str, object]:
        """Validate and persist a model profile."""
        if not data.get("name"):
            msg = "Model profile name is required."
            raise AcpSessionError(msg)
        self.load_registries()
        profile_data = dict(data)
        raw_id = profile_data.get("id")
        if raw_id is not None and raw_id != "":
            if not isinstance(raw_id, str):
                msg = "model profile id must be a string."
                raise AcpSessionError(msg)
            stripped_id = raw_id.strip()
            if not stripped_id:
                msg = "model profile id is required."
                raise AcpSessionError(msg)
            resolved_id = self._resolve_model_profile_id(stripped_id)
            profile_id = _safe_profile_file_stem(resolved_id, field_name="model profile id")
            profile_data["id"] = profile_id
        else:
            profile_id = ""
        existing = self._model_registry.get(profile_id) if profile_id else None
        if existing is not None:
            merged = jsonable_dataclass(existing)
            # Skip only absent (None) fields; an explicit "" clears the field (e.g.
            # base_url, http_headers, chat_options) so stale endpoints/auth don't linger.
            # api_key is the sole exception: ""/"***"/None all preserve the stored secret.
            merged.update({key: value for key, value in profile_data.items() if value is not None})
            if profile_data.get("api_key") in {None, "", "***"}:
                merged["api_key"] = existing.api_key
            profile_data = merged
        else:
            # No profile to restore the secret from (e.g. read-copy-write with a new
            # id), so a still-masked api_key would persist literally. Reject it, like
            # the MCP secret handling in _reject_unresolved_masked_mcp_secrets.
            if profile_data.get("api_key") == _MASK:
                msg = (
                    "Model profile api_key is still masked; re-enter the secret after renaming or copying the profile."
                )
                raise AcpSessionError(msg)
            profile_data.setdefault("id", uuid.uuid4().hex[:12])
        profile_data["id"] = _safe_profile_file_stem(profile_data["id"], field_name="model profile id")
        profile = _model_profile_from_data(profile_data)
        profile.id = _safe_profile_file_stem(profile.id, field_name="model profile id")
        target_path = _model_profile_save_target(profile.id, self._model_registry.source_paths(profile.id))
        try:
            path = (
                save_model_profile(profile, path=target_path)
                if target_path is not None
                else save_model_profile(profile)
            )
        except ValueError as exc:
            raise AcpSessionError(str(exc)) from exc
        self._model_registry.register(profile, source=path if isinstance(path, Path) else None)
        return {"profile": _model_profile_info(profile), "path": str(path)}

    def delete_model_profile(self, profile_id: str) -> dict[str, object]:
        """Delete a model profile from disk and registry."""
        if not isinstance(profile_id, str):
            msg = "model profile id must be a string."
            raise AcpSessionError(msg)
        self.load_registries()
        resolved_id = self._resolve_model_profile_id(profile_id)
        profile_id = _safe_profile_file_stem(resolved_id, field_name="model profile id")
        registered = self._model_registry.get(profile_id) is not None
        source_paths = self._model_registry.source_paths(profile_id)
        deleted = False
        # The same id may be registered from several files (an edit-save writes the
        # canonical ``<id>.yaml`` next to the ``.yml`` it was loaded from). Remove
        # every one of them, or a reload will resurrect the profile from the file
        # that was left behind.  ``delete_model_profile`` validates ownership.
        for path in source_paths:
            if delete_model_profile(profile_id, path=path):
                deleted = True
        if not source_paths and registered:
            deleted = delete_model_profile(profile_id)
        # Always drop the in-memory entry.  The file may already be gone (deleted
        # externally), and leaving a stale entry keeps the profile selectable
        # until the next process restart.
        self._model_registry.remove(profile_id)
        return {"id": wire_profile_id(profile_id), "deleted": deleted}

    def set_config_option(self, key: str, value: object) -> dict[str, object]:
        """Persist a supported Chrys config option to the user settings document.

        Validation is the settings store's own: the same coercer that will
        read the value back judges it on the way in, and a rejected value
        never reaches the file.

        No ``os.environ`` mirror: a mirrored value would come back as the
        ``ENV`` layer and outrank the very document this just wrote. The one
        exception is the model pointer, whose environment entry is this
        process's live selection channel, not a configuration source.

        Document, pointer and published settings move together under one lock.
        Concurrent requests reach this from separate worker threads, and the
        pointer outranks the document it was written from — so two clients
        setting a model interleaved can otherwise commit one profile to disk
        and install the other as the live pointer, leaving a process whose
        model changes when it restarts.
        """
        option = _config_option(key)
        text_value = "" if value is None else str(value)
        if text_value and option.logical_key in _MODEL_PROFILE_CONFIG_KEYS:
            text_value = self._resolve_config_model_profile_value(text_value)
        with self._global_settings_lock:
            result = (
                persist({option.setting_key: text_value}) if text_value else persist({}, remove=(option.setting_key,))
            )
            try:
                result.require_saved()
            except ConfigValueError as exc:
                msg = f"Could not save config option {key!r}. {exc}"
                raise AcpSessionError(msg) from exc
            stored = result.written[option.setting_key] if text_value else ""
            if option.env_alias == MODEL_POINTER_ENV:
                pointer = str(stored) if stored else None
                set_model_pointer(pointer, origin=SettingOrigin(layer=Source.PROCESS_RUNTIME))
            self._refresh_default_settings()
        return {
            "key": key,
            "envKey": option.env_alias,
            "settingKey": option.setting_key,
            "value": _config_option_wire_value(option, stored),
        }

    def get_config_options(self, session_id: str | None = None) -> dict[str, object]:
        """Return supported config options: durable values plus provenance.

        ``value`` is what the user document stores. The effective pair is
        named ``baseValue``/``baseSource`` because without a ``session_id``
        the manager — which holds many sessions — can only answer for its
        base settings, not claim any one session's view. Passing a
        ``session_id`` adds ``sessionValue``/``sessionSource`` read from that
        session's own loaded settings.

        The whole snapshot is taken inside the same transaction lock the
        writers hold. Without it this read falls into the gap a write leaves
        between committing the document and republishing the base settings —
        the document's file lock is released at the first of those, not the
        second — and the reply pairs the newly stored ``value`` with the
        superseded ``baseValue``/``baseSource``, which is exactly the
        contradiction the three fields exist to rule out. Taking the lock
        before the document's own is the order every writer uses.
        """
        with self._global_settings_lock:
            session_loaded = self.get(session_id).host.engine.loaded_settings if session_id else None
            doc = read_yaml_doc(user_settings_path()) or {}
            keys = frozenset(option.setting_key for option in _SUPPORTED_CONFIG_OPTIONS)
            values, _ = flatten_user_doc(doc, keys)
            base = self._loaded_settings
            base_values = asdict(base.settings)
            session_values = asdict(session_loaded.settings) if session_loaded is not None else {}
        fields = _config_setting_fields()

        options: list[dict[str, object]] = []
        for option in _SUPPORTED_CONFIG_OPTIONS:
            entry: dict[str, object] = {
                "key": option.logical_key,
                "envKey": option.env_alias,
                "settingKey": option.setting_key,
                "value": _config_option_wire_value(option, values.get(option.setting_key, "")),
                "baseValue": _config_option_wire_value(option, base_values[fields[option.setting_key]]),
                "baseSource": base.source_for(option.setting_key).layer.name.lower(),
            }
            if session_loaded is not None:
                entry["sessionValue"] = _config_option_wire_value(option, session_values[fields[option.setting_key]])
                entry["sessionSource"] = session_loaded.source_for(option.setting_key).layer.name.lower()
            options.append(entry)
        payload: dict[str, object] = {"options": options}
        if session_id:
            payload["sessionId"] = session_id
        return payload

    async def test_mcp_server(self, data: dict[str, object]) -> dict[str, object]:
        """Run a one-shot MCP connection test for a config payload."""
        config = _mcp_config_from_data(data)
        adapter = MCPAdapter(reserved_tool_names=chrys_reserved_tool_names())
        try:
            await adapter.test_connection(config)
        except Exception as exc:
            return {
                "ok": False,
                "name": config.name,
                "message": str(exc),
                "bannerLines": list(getattr(exc, "banner_lines", []) or []),
            }
        return {"ok": True, "name": config.name, "message": "Connected."}

    def _build_host(
        self,
        *,
        profile_name: str,
        session_id: str | None = None,
        cwd: str,
        loaded_settings: LoadedSettings,
        workspace: Workspace | None,
        mcp_overlay: list[MCPServerConfig],
        workspace_snapshot: RegistrySnapshot | None = None,
    ) -> tuple[ChrysSessionHost, SessionTitleUpdater]:
        """Construct a session host plus its per-session auto-title updater.

        The updater's turn callbacks must be wired at engine construction,
        but the updater itself needs the constructed host's bus and engine —
        hence the late-bound slot.
        """
        updater_slot: list[SessionTitleUpdater] = []
        process_on_successful_turn = self._on_successful_turn

        def _on_successful_turn() -> None:
            if process_on_successful_turn is not None:
                process_on_successful_turn()
            if updater_slot:
                updater_slot[0].on_turn_finished()

        def _on_turn_started() -> None:
            if updater_slot:
                updater_slot[0].on_turn_started()

        host = ChrysSessionHost(
            profile_name=profile_name,
            session_id=session_id,
            loaded_settings=loaded_settings,
            agent_registry=self._agent_registry,
            model_registry=self._model_registry,
            state_store=self._state_store,
            approval_mode=self._approval_mode,
            cwd=cwd,
            workspace=workspace,
            workspace_snapshot=workspace_snapshot,
            mcp_overlay=mcp_overlay,
            allow_user_interaction=True,
            on_successful_turn=_on_successful_turn,
            on_turn_started=_on_turn_started,
            surface=SessionSurface.ACP,
            pause_failed_sub_agents=self.pause_failed_sub_agents,
        )
        updater = SessionTitleUpdater(host.event_bus, self._state_store, engine_getter=lambda: host.engine)
        updater_slot.append(updater)
        return host, updater

    async def new_session(
        self,
        *,
        cwd: str | None,
        additional_directories: list[str] | None = None,
        mcp_servers: list[acp_schema.HttpMcpServer | acp_schema.SseMcpServer | acp_schema.McpServerStdio] | None,
        warnings: list[Warning] | None = None,
    ) -> ManagedSession:
        """Create and start a new Chrys session.

        Args:
            warnings: Collects what this session's settings load had to
                reject — a denied or dormant project key, for one. Session
                creation runs outside any prompt turn, so nothing forwards bus
                events; a caller that does not collect these has no other way
                to learn the cwd it named carries settings that did not apply.
        """
        resolved_cwd = await run_abandonable("icode-acp-workspace", self._resolve_requested_cwd, cwd)
        workspace = (
            await run_abandonable("icode-acp-workspace", _workspace_from_dirs, resolved_cwd, additional_directories)
            if additional_directories
            else None
        )
        async with self._lock:
            self.load_registries()
            profile = self._agent_registry.resolve_selector(self._profile_name)
            if profile is None:
                raise _agent_profile_not_found(self._profile_name, self._agent_registry)
            mcp_overlay = _mcp_overlay(mcp_servers)
            # Off-thread: the load reads settings files. Derived per session
            # because each session's cwd names its own project trust domain.
            session_loaded = await asyncio.to_thread(self._session_loaded_settings, resolved_cwd)
            if warnings is not None:
                warnings.extend(settings_warning_events(session_loaded))
            host, title_updater = self._build_host(
                profile_name=profile.name,
                cwd=resolved_cwd,
                loaded_settings=session_loaded,
                workspace=workspace,
                mcp_overlay=mcp_overlay,
            )
            # ACP owns the ask_user lifetime, so its injected timeout survives a
            # settings reload instead of reverting to the env default.
            host.engine.pin_ask_user_timeout()
            try:
                await self._start_host(host, warnings)
            except BaseException:
                await _shutdown_after_failed_start(host, title_updater)
                raise
            session_id = host.session_id
            if session_id is None:
                msg = f"{APP_DISPLAY_NAME} did not create a session id."
                await _shutdown_after_failed_start(host, title_updater)
                raise AcpSessionError(msg)
            managed = ManagedSession(
                session_id=session_id,
                cwd=resolved_cwd,
                profile_name=profile.name,
                host=host,
                title_updater=title_updater,
            )
            self._sessions[session_id] = managed
            return managed

    async def load_session(
        self,
        *,
        cwd: str | None,
        session_id: str,
        additional_directories: list[str] | None = None,
        mcp_servers: list[acp_schema.HttpMcpServer | acp_schema.SseMcpServer | acp_schema.McpServerStdio] | None,
        warnings: list[Warning] | None = None,
    ) -> ManagedLoadResult:
        """Restore an existing Chrys session.

        Args:
            warnings: Same contract as :meth:`new_session`; empty when an
                already-active session is reused, because nothing was loaded.
        """
        async with contextlib.AsyncExitStack() as locks:
            existing = self._resolve_active_session(session_id)
            if existing is None:
                # Close must see a cold load from its first wait, even when the request uses a short ID.
                await locks.enter_async_context(self._saved_session_lock(session_id))
                existing = self._resolve_active_session(session_id)
            resolved_cwd = await run_abandonable("icode-acp-workspace", self._resolve_requested_cwd, cwd)
            self.load_registries()
            mcp_overlay = _mcp_overlay(mcp_servers)
            if existing is not None:
                await locks.aclose()
                return await self._reuse_active_session(
                    existing, resolved_cwd, additional_directories, bool(mcp_overlay)
                )
            canonical_id, meta = await self._resolve_session_meta(session_id)
            if canonical_id in self._delete_claims:
                raise AcpSessionError(f"ACP session is closing: {canonical_id}")
            snapshot = await run_abandonable("icode-acp-workspace", store_workspace_snapshot, self._state_store)
            try:
                await run_abandonable(
                    "icode-acp-workspace", self._validate_saved_cwd, meta, resolved_cwd, snapshot=snapshot
                )
                workspace = (
                    await run_abandonable(
                        "icode-acp-workspace",
                        _workspace_from_dirs,
                        resolved_cwd,
                        additional_directories,
                        keep_missing=True,
                    )
                    if additional_directories is not None
                    else None
                )
                session_loaded = await asyncio.to_thread(self._session_loaded_settings, resolved_cwd)
                host, title_updater = self._build_host(
                    profile_name="",
                    session_id=canonical_id,
                    cwd=resolved_cwd,
                    loaded_settings=session_loaded,
                    workspace=workspace,
                    mcp_overlay=mcp_overlay,
                    workspace_snapshot=snapshot,
                )
            except Exception as exc:
                if warnings is not None and snapshot.error is not None:
                    warnings.append(registry_unreadable_warning(canonical_id, snapshot.error))
                raise AcpSessionError(str(exc)) from exc
            host.engine.pin_ask_user_timeout()
            try:
                await self._start_host(host, warnings)
                if host.session_id != canonical_id or host.engine.current.loaded is None:
                    raise AcpSessionError("Session history was restored, but no live runtime is available.")
            except BaseException as exc:
                await _shutdown_after_failed_start(host, title_updater)
                if isinstance(exc, HeadlessRunError):
                    raise AcpSessionError(_english_error_with_hint(exc.event, fallback=str(exc))) from exc
                if isinstance(exc, Exception):
                    raise AcpSessionError(str(exc)) from exc
                raise
            if warnings is not None:
                warnings.extend(settings_warning_events(host.engine.loaded_settings))
            managed = ManagedSession(
                session_id=canonical_id,
                cwd=resolved_cwd,
                profile_name=host.engine.current_profile_snapshot().to_profile or meta.agent_profile,
                host=host,
                title_updater=title_updater,
            )
            managed.remember_workspace(_installed_workspace(managed))
            self._sessions[canonical_id] = managed
            return ManagedLoadResult(
                session=managed,
                reused_existing=False,
                recovered_from_sidecar=host.engine.recovered_from_sidecar,
            )

    def _saved_session_lock(self, session_id: str) -> asyncio.Lock:
        key = session_short_id(session_id.strip()).lower()
        return self._saved_session_locks.setdefault(key, asyncio.Lock())

    async def _reuse_active_session(
        self,
        session: ManagedSession,
        cwd: str,
        additional_directories: list[str] | None,
        has_mcp_overlay: bool,
    ) -> ManagedLoadResult:
        async with contextlib.AsyncExitStack() as locks:
            if additional_directories is not None and not has_mcp_overlay:
                await locks.enter_async_context(session.mutation_lock)
            installed = await self._validate_active_cwd(session, cwd)
            short_id = session_short_id(session.session_id)
            if has_mcp_overlay:
                raise AcpSessionError(
                    f"Session '{short_id}' is already active. Close it before reloading with MCP server overlays."
                )
            if additional_directories is not None and not (
                installed is not None
                and await run_abandonable(
                    "icode-acp-workspace", _workspace_extra_dirs_match, additional_directories, installed
                )
            ):
                raise AcpSessionError(
                    f"Session '{short_id}' is already active. Close it before reloading with additional directories."
                )
            if self.get(session.session_id) is not session:
                raise AcpSessionError(f"ACP session is no longer active: {session.session_id}")
            return ManagedLoadResult(
                session=session,
                reused_existing=True,
                recovered_from_sidecar=session.host.engine.recovered_from_sidecar,
            )

    @staticmethod
    async def _start_host(host: ChrysSessionHost, warnings: list[Warning] | None) -> None:
        """Forward workspace notices emitted before the prompt event stream exists."""
        if warnings is None:
            await host.start()
            return
        async with collect_workspace_warnings(host.event_bus, WORKSPACE_WARNING_CODES, warnings):
            await host.start()

    async def list_sessions(
        self,
        *,
        cwd: str | None,
        cursor: str | None,
        additional_directories: list[str] | None = None,
    ) -> tuple[list[acp_schema.SessionInfo], str | None]:
        """List saved sessions scoped to this ACP workspace.

        ``additional_directories`` is an exact, ordered additional-root filter for
        Unspecified sessions: when supplied with at least one root, such a session
        matches only if its current (or, when closed, saved) extra roots equal the request. Workspace
        sessions skip this filter because their roots come from the workspace
        definition. When omitted or empty, all sessions for ``cwd`` are returned
        (their roots are reported back via ``additionalDirectories``).
        """
        if cwd is None and self._process_cwd is None:
            return [], None
        sessions = cast(list[ChatSessionMeta], await self._state_store.list_sessions(kind="chat"))
        active = {
            meta.session_id: (session.cwd, session.host.engine.workspace)
            for meta in sessions
            if (session := self._sessions.get(meta.session_id)) is not None
        }
        return await run_abandonable(
            "icode-acp-workspace",
            self._list_sessions_for_workspace,
            sessions,
            active,
            cwd,
            cursor,
            additional_directories,
        )

    def _list_sessions_for_workspace(
        self,
        sessions: list[ChatSessionMeta],
        active: dict[str, tuple[str, Workspace | None]],
        cwd: str | None,
        cursor: str | None,
        additional_directories: list[str] | None,
    ) -> tuple[list[acp_schema.SessionInfo], str | None]:
        requested_cwd = self._resolve_requested_cwd(cwd)
        snapshot = store_workspace_snapshot(self._state_store)
        matches = []
        registered_roots: dict[str, list[str]] = {}
        for meta in sessions:
            registered = snapshot.session_workspace(meta.session_id)
            active_location = active.get(meta.session_id)
            location_cwd, scope = active_location if active_location is not None else (meta.primary_cwd, registered)
            workspace = scope if scope is not None and scope.id else None
            catalog_cwd = _catalog_cwd(location_cwd, workspace)
            if workspace is not None:
                if (resolved_cwd := resolve_workspace_directory(catalog_cwd)) is None:
                    continue
                catalog_cwd = resolved_cwd
                if (
                    meta.session_id in active
                    and registered is not None
                    and (registered_cwd := resolve_workspace_directory(registered.primary_cwd)) is not None
                    and same_directory(catalog_cwd, registered_cwd)
                ):
                    catalog_cwd = registered_cwd
            if _workspace_cwd_matches(catalog_cwd, requested_cwd, has_workspace=workspace is not None):
                if active_location is None and workspace is not None:
                    if workspace.id not in registered_roots:
                        registered_roots[workspace.id] = _reference_roots(workspace, _reference_paths(workspace))
                    roots = registered_roots[workspace.id]
                elif scope is not None:
                    roots = _reference_paths(scope)
                else:
                    roots = [] if active_location is not None else _session_extra_dirs(meta)
                matches.append((meta, catalog_cwd, workspace is not None, roots))
        if additional_directories and (not matches or any(not has_workspace for _, _, has_workspace, _ in matches)):
            resolved_additional = [_resolve_dir(path) for path in additional_directories]
            matches = [
                (meta, catalog_cwd, has_workspace, roots)
                for meta, catalog_cwd, has_workspace, roots in matches
                if has_workspace or _extra_dirs_match(resolved_additional, roots)
            ]
        ordered = sorted(
            matches,
            key=lambda row: (row[0].updated_at, row[0].session_id),
            reverse=True,
        )
        start = _decode_cursor(cursor)
        page_size = 50
        page = ordered[start : start + page_size]
        next_cursor = str(start + page_size) if start + page_size < len(ordered) else None
        return [_session_info(meta, catalog_cwd, roots) for meta, catalog_cwd, _, roots in page], next_cursor

    def get(self, session_id: str) -> ManagedSession:
        """Return an active managed session."""
        session = self._sessions.get(session_id)
        if session is None or session.closing:
            msg = f"ACP session is not active: {session_id}"
            raise AcpSessionError(msg)
        return session

    @contextlib.asynccontextmanager
    async def _mutating_session(self, session: ManagedSession) -> AsyncGenerator[None]:
        retire = False
        try:
            async with session.mutation_lock:
                if self._sessions.get(session.session_id) is not session or session.closing:
                    raise AcpSessionError(f"ACP session is not active: {session.session_id}")
                try:
                    yield
                finally:

                    async def audit_runtime() -> None:
                        nonlocal retire
                        engine = session.host.engine
                        async with engine.permits.gate_lock:
                            if (
                                session.host.session_id != session.session_id
                                or engine.current.loaded is None
                                or engine.session.shutting_down
                            ):
                                session.begin_close()
                                retire = True

                    await finish_close(asyncio.create_task(audit_runtime()))
        finally:
            # Never join a close task while holding either of the locks it needs.
            if retire:
                await finish_close(asyncio.create_task(self._retire_lost_session(session)))

    async def _retire_lost_session(self, session: ManagedSession) -> None:
        if not session.closing:
            engine = session.host.engine
            async with engine.permits.gate_lock:
                if (
                    session.host.session_id == session.session_id
                    and engine.current.loaded is not None
                    and not engine.session.shutting_down
                ):
                    return
                session.begin_close()
        await self.close(session.session_id, expected=session)

    def tool_kind_resolver(self, session_id: str | ManagedSession) -> Callable[[str], str]:
        """Return a resolver for live tool kinds in an active session."""
        session = session_id if isinstance(session_id, ManagedSession) else self.get(session_id)
        return session.host.engine.tool_kind_for_name

    async def cancel(self, session_id: str) -> None:
        """Cancel an active session turn.

        Deliberately tolerates a session already marked closing: close and
        delete stop prompt admission first and interrupt second, so the
        interrupt must still reach the turn that is being drained.
        """
        session = self._sessions.get(session_id)
        if session is None:
            msg = f"ACP session is not active: {session_id}"
            raise AcpSessionError(msg)
        session.cancels_requested += 1
        for stop in session.workspace_preflight_stops:
            stop.set()
        if session.workspace_stop is not None:
            # Stop an uncommitted command without waiting for slow folder reads.
            session.workspace_stop.set()
        await session.host.cancel_current_turn()

    async def inject(self, session_id: str, text: str) -> None:
        """Inject a prompt into the active turn (rejects when none is running)."""
        session = self.get(session_id)
        if not session.host.engine.is_turn_active:
            # Publishing UserMessage here would start a brand-new turn outside any
            # ACP session/prompt stream (no PromptResponse, no standard updates).
            # session/prompt is the path for new turns; injection requires an active one.
            msg = "No active turn to inject into."
            raise AcpSessionError(msg)
        # UserInject (not UserMessage) never starts a turn, so even if the turn ends
        # between the guard above and event delivery, this cannot spawn a stray run.
        await session.host.event_bus.publish(UserInject(text=text, session_id=session.host.session_id))

    async def rollback(
        self,
        session_id: str,
        *,
        target_turn: int,
        revert_changes: bool,
        selected_paths: list[str] | None,
        synchronize: Callable[[ManagedSession, RollbackResult], Awaitable[None]] | None = None,
    ) -> RollbackResult:
        """Fence the captured host through rollback, history replay and plan sync."""
        session = self.get(session_id)
        engine = session.host.engine
        command = UserRollback(
            session_id=session.session_id,
            target_turn=target_turn,
            revert_changes=revert_changes,
            selected_paths=selected_paths,
            expected_current_turn=engine.current_turn_number,
            expected_conversation_revision=engine.conversation_revision,
            expected_workspace_cwd=engine.session.workspace_cwd(),
            expected_build_generation=engine.build_generation,
        )
        async with self._mutating_session(session):
            if engine.execution_busy() or not session.reserve_turn():
                raise AcpSessionError("Rollback is not available while a turn is active.")
            reserved = True
            try:
                async with session.prompt_lock:
                    # Admission is fenced now. A later prompt may reserve its
                    # turn, but cannot run until replay releases this lock.
                    session.release_turn()
                    reserved = False
                    cancelled = None
                    try:
                        await session.host.event_bus.publish(command)
                    except asyncio.CancelledError as exc:
                        cancelled = exc
                    result = command.result
                    if result is None:
                        if cancelled is not None:
                            raise cancelled
                        raise AcpSessionError("Rollback returned no result.")
                    if result.runtime_session_id is None:
                        # Close admission before releasing the replay lock. The
                        # mutation finalizer joins teardown after both locks drain.
                        async with engine.permits.gate_lock:
                            session.begin_close()
                    rollback = result.rollback
                    sync_error: Exception | None = None
                    if (
                        result.committed
                        and rollback is not None
                        and rollback.reached_target
                        and synchronize is not None
                    ):

                        async def synchronize_captured() -> None:
                            nonlocal sync_error
                            try:
                                await synchronize(session, rollback)
                            except Exception as exc:
                                sync_error = exc

                        await finish_close(asyncio.create_task(synchronize_captured()))
                    if cancelled is not None:
                        raise cancelled
                    if result.error is not None:
                        detail = _english_error_with_hint(result.error, fallback="Rollback failed.")
                        if rollback is not None:
                            files = _rollback_file_details(rollback)
                            if files:
                                detail += "\n\n" + files
                            if rollback.reached_target:
                                detail = f"Rolled back to turn {rollback.target_turn}, but {detail}"
                        if sync_error is not None:
                            sync_detail = (
                                f"{type(sync_error).__name__}: {sync_error}"
                                if str(sync_error)
                                else type(sync_error).__name__
                            )
                            detail += f"\n\nFailed to synchronize rollback state: {sync_detail}"
                            raise RuntimeError(detail) from sync_error
                        raise AcpSessionError(detail)
                    if rollback is None or not rollback.reached_target:
                        raise AcpSessionError("Rollback did not reach the requested turn.")
                    if sync_error is not None:
                        sync_detail = (
                            f"{type(sync_error).__name__}: {sync_error}"
                            if str(sync_error)
                            else type(sync_error).__name__
                        )
                        raise RuntimeError(
                            f"Rolled back to turn {rollback.target_turn}, "
                            f"but failed to synchronize rollback state: {sync_detail}"
                        ) from sync_error
                    return rollback
            finally:
                if reserved:
                    session.release_turn()

    async def retry_sub_agent(self, session_id: str, invocation_id: str) -> None:
        """Request retry for a paused sub-agent invocation."""
        session = self.get(session_id)
        await session.host.event_bus.publish(
            InvocationRetryRequested(invocation_id=invocation_id, session_id=session.host.session_id)
        )

    async def abort_sub_agent(self, session_id: str, invocation_id: str) -> None:
        """Request abort for a paused sub-agent invocation."""
        session = self.get(session_id)
        await session.host.event_bus.publish(
            InvocationAbortRequested(invocation_id=invocation_id, session_id=session.host.session_id)
        )

    async def skip_sleep(self, session_id: str, call_id: str) -> None:
        """Request that an active sleep tool call finish early."""
        if not call_id:
            msg = "call_id is required."
            raise AcpSessionError(msg)
        session = self.get(session_id)
        await session.host.event_bus.publish(SleepSkip(call_id=call_id))

    async def set_approval_mode(self, session_id: str, mode: str) -> ApprovalModeUpdated:
        """Set the runtime approval mode and wait for backend confirmation."""
        session = self.get(session_id)
        bus = session.host.event_bus

        async with self._mutating_session(session):
            loop = asyncio.get_running_loop()
            result_future: asyncio.Future[ApprovalModeUpdated] = loop.create_future()

            async def _on_updated(event: ApprovalModeUpdated) -> None:
                if event.session_id == session.host.session_id and event.mode == mode and not result_future.done():
                    result_future.set_result(event)

            await bus.subscribe(ApprovalModeUpdated, _on_updated)
            try:
                await bus.publish(SetApprovalMode(mode=mode, persist=False, session_id=session.host.session_id))
                return await asyncio.wait_for(result_future, timeout=5)
            except TimeoutError as exc:
                msg = f"Timed out waiting for approval mode update: {mode}"
                raise AcpSessionError(msg) from exc
            finally:
                await bus.unsubscribe(ApprovalModeUpdated, _on_updated)

    async def switch_agent(self, session_id: str, profile_name: str) -> ProfileSwitched:
        """Switch the active session to another agent profile."""
        session = self.get(session_id)
        async with self._mutating_session(session):
            self.load_registries()
            profile = self._agent_registry.resolve_selector(profile_name)
            if profile is None:
                # Invalid profiles publish an Error rather than ProfileSwitched, so reject
                # here instead of waiting out the 60s timeout for an event that never comes.
                raise _agent_profile_not_found(profile_name, self._agent_registry)
            if session.profile_name == profile.name:
                return session.host.engine.current_profile_snapshot()
            result = await self._await_runtime_mutation_locked(
                session,
                AgentProfileSwitch(profile_name=profile.name, session_id=session.host.session_id),
                ProfileSwitched,
                timeout_message=f"Timed out waiting for profile switch: {profile.name}",
                failure_message="Profile switch failed.",
            )
            session.profile_name = result.to_profile or profile.name
            return result

    async def _await_runtime_mutation_locked(
        self,
        session: ManagedSession,
        command: Event,
        result_type: type[_RuntimeEventT],
        *,
        timeout_message: str,
        failure_message: str,
        timeout: float | None = 60,
        warnings: list[Warning] | None = None,
    ) -> _RuntimeEventT:
        """Publish under the session mutation lock and collect the result, failure, and optional warnings."""
        bus = session.host.event_bus
        sid = session.host.session_id
        loop = asyncio.get_running_loop()

        future: asyncio.Future[_RuntimeEventT] = loop.create_future()

        async def _on_result(event: _RuntimeEventT) -> None:
            if event.session_id == sid and not future.done():
                future.set_result(event)

        async def _on_error(event: Error) -> None:
            if event.session_id == sid and not future.done():
                future.set_exception(AcpSessionError(event.message or event.code or failure_message))

        async def _on_load_failed(event: AgentLoadFailed) -> None:
            if event.session_id == sid and not future.done():
                future.set_exception(AcpSessionError(event.message or failure_message))

        async def _on_warning(event: Warning) -> None:
            if event.session_id == sid and warnings is not None:
                warnings.append(event)

        await bus.subscribe(result_type, _on_result)
        await bus.subscribe(Error, _on_error)
        await bus.subscribe(AgentLoadFailed, _on_load_failed)
        await bus.subscribe(Warning, _on_warning)
        try:
            await bus.publish(command)
            return await asyncio.wait_for(future, timeout=timeout)
        except TimeoutError as exc:
            raise AcpSessionError(timeout_message) from exc
        finally:
            await bus.unsubscribe(result_type, _on_result)
            await bus.unsubscribe(Error, _on_error)
            await bus.unsubscribe(AgentLoadFailed, _on_load_failed)
            await bus.unsubscribe(Warning, _on_warning)

    async def set_model_profile(self, session_id: str, profile_id: str) -> ModelProfileSwitched:
        """Switch the active model for this session while preserving the saved default."""
        session = self.get(session_id)
        async with self._mutating_session(session):
            self.load_registries()
            # Resolve through the shared lookup so a corrupt model file is named
            # with its path and parse reason here too, not just on read.
            profile = self.get_model_profile(profile_id)
            resolved_id = profile.id
            return await self._await_runtime_mutation_locked(
                session,
                SetModelProfile(profile_id=resolved_id, session_id=session.session_id),
                ModelProfileSwitched,
                timeout_message=f"Timed out waiting for model switch: {wire_profile_id(resolved_id)}",
                failure_message="Model switch failed.",
            )

    async def session_history(self, *, cwd: str | None, session_id: str) -> tuple[str, SessionTranscript | None]:
        """Return persisted messages, folds and turn records, scoped to the requesting workspace cwd.

        Mirrors ``load``/``delete`` scoping so a client cannot read another
        workspace's session history just by knowing its id.
        """
        resolved_cwd = await run_abandonable("icode-acp-workspace", self._resolve_requested_cwd, cwd)
        existing = self._resolve_active_session(session_id)
        if existing is not None:
            await self._validate_active_cwd(existing, resolved_cwd)
            transcript = await self._state_store.load_session_transcript(
                existing.session_id,
                prefer_recovery=existing.host.engine.recovered_from_sidecar,
                include_folds=True,
            )
            return existing.session_id, transcript
        canonical_id, meta = await self._resolve_session_meta(session_id)
        await run_abandonable("icode-acp-workspace", self._validate_saved_cwd, meta, resolved_cwd)
        prefer_recovery = await self._meta_resolved_from_recovery(canonical_id, meta)
        return canonical_id, await self._state_store.load_session_transcript(
            canonical_id, prefer_recovery=prefer_recovery, include_folds=True
        )

    async def session_turn_context(self, *, cwd: str | None, session_id: str) -> tuple[str, Path, list[TurnRecord]]:
        """Return a session's directory and turn registry, scoped to the requesting cwd.

        The same scope as ``session_history``. The registry is read where it is
        authoritative: an active session's engine holds the turns it has run but
        not yet saved, while an inactive one is read from its persisted state. A
        session with no stored state and no live engine returns no records
        rather than failing — its trajectory log is still worth reading.
        """
        resolved_cwd = await run_abandonable("icode-acp-workspace", self._resolve_requested_cwd, cwd)
        existing = self._resolve_active_session(session_id)
        if existing is not None:
            await self._validate_active_cwd(existing, resolved_cwd)
            return (
                existing.session_id,
                self._state_store.session_dir(existing.session_id),
                existing.host.engine.turn_records(),
            )
        canonical_id, meta = await self._resolve_session_meta(session_id)
        await run_abandonable("icode-acp-workspace", self._validate_saved_cwd, meta, resolved_cwd)
        prefer_recovery = await self._meta_resolved_from_recovery(canonical_id, meta)
        transcript = await self._state_store.load_session_transcript(canonical_id, prefer_recovery=prefer_recovery)
        return canonical_id, self._state_store.session_dir(canonical_id), transcript.turns if transcript else []

    async def reload_settings(
        self,
        session_id: str,
        *,
        warnings: list[Warning] | None = None,
        follow_process_model: bool = False,
    ) -> SettingsReloaded:
        """Reload settings/profile files for an active session.

        Awaits the rebuild so a failed soft-restart (``AgentLoadFailed``, which
        the bus otherwise swallows) surfaces as an error instead of a silent
        success — mirroring the model/workspace/profile mutations.

        Args:
            warnings: Collects the settings this reload had to reject. A reload
                is a request whose whole point is "apply what I just wrote", so
                a client that is told it succeeded and never told which of its
                values was dropped has been misinformed. Nothing else on the bus
                is listening: warnings published outside a prompt turn reach no
                subscriber, and the bus does not replay them to later ones.
            follow_process_model: The default model was just set for the whole
                process, so what this session settled on earlier ends.
        """
        session = self.get(session_id)
        async with self._mutating_session(session):
            result = await self._reload_settings_locked(
                session, warnings=warnings, follow_process_model=follow_process_model
            )
        await asyncio.to_thread(self._refresh_default_settings)
        return result

    async def _reload_settings_locked(
        self, session: ManagedSession, *, warnings: list[Warning] | None, follow_process_model: bool
    ) -> SettingsReloaded:
        # These versions must stay stable while a full reload on this session runs.
        self._agent_registry.load_all()
        self._model_registry.load_all()
        return await self._await_runtime_mutation_locked(
            session,
            SettingsReload(follow_process_model=follow_process_model),
            SettingsReloaded,
            timeout_message="Timed out waiting for settings reload.",
            failure_message="Settings reload failed.",
            warnings=warnings,
        )

    async def reload_settings_full(
        self, session_id: str, *, warnings: list[Warning] | None = None
    ) -> dict[str, JsonValue]:
        """Reread everything for one session, within one budget from before the wait for its lock.

        The strict read, the catalogs, hooks and a reconnect of each MCP server
        run as the TUI's ``/reload`` does, inside the publish, with the model it
        selects staying on this session. A timeout cancels whatever is running:
        an uncommitted candidate is dropped, the permit and the lock are released,
        and a turn being finished is only waited for, never cancelled.

        Past the commit point the reply says what was installed, even when the
        rest of the reload failed or ran out of time.
        """
        session = self.get(session_id)
        handle = session.host.engine.settings_handle
        deadline = asyncio.get_running_loop().time() + FULL_RELOAD_BUDGET_SECONDS
        before: LoadedSettings | None = None
        result: SettingsReloaded | None = None
        unfinished: str | None = None
        try:
            async with asyncio.timeout_at(deadline), self._mutating_session(session):
                before = handle.base
                result = await self._await_runtime_mutation_locked(
                    session,
                    SettingsReload(manual=True, session_scoped_model=True, session_id=session.host.session_id),
                    SettingsReloaded,
                    timeout_message="Timed out waiting for full settings reload.",
                    failure_message="Full settings reload failed.",
                    # The request's deadline is the only one: this one would start after the publish.
                    timeout=None,
                    warnings=warnings,
                )
        except TimeoutError as exc:
            unfinished = f"Timed out after {FULL_RELOAD_BUDGET_SECONDS:g} seconds."
            if before is None or handle.base is before:
                raise AcpSessionError(f"Full settings reload failed: {unfinished} Nothing was changed.") from exc
        except AcpSessionError as exc:
            if before is None or handle.base is before:
                raise
            unfinished = str(exc)
        # The rebuild may have fallen back from an agent whose file went away.
        session.profile_name = session.host.engine.current_profile_snapshot().to_profile or session.profile_name
        try:
            async with asyncio.timeout_at(deadline):
                await asyncio.to_thread(self._refresh_default_settings, strict=True)
        except Exception:
            # Installed already, and a new session reads the files for itself.
            logger.warning("Could not refresh the ACP defaults after a full reload", exc_info=True)
        lines = result.report if result is not None else ()
        reply: dict[str, JsonValue] = {
            "scope": "full",
            "installed": True,
            "complete": unfinished is None,
            "report": [entry for line in lines if (entry := _report_line(line)) is not None],
        }
        if unfinished is not None:
            reply["detail"] = unfinished
        return reply

    async def apply_config_option(
        self,
        session_id: str,
        key: str,
        value: object,
        *,
        warnings: list[Warning] | None = None,
    ) -> dict[str, object]:
        """Persist a config option and reload the target session.

        The session is validated *before* the document write so a missing,
        stale, or inactive ``session_id`` fails the request without leaving the
        persisted config mutated. The write itself is global — it lands in the
        user settings document, whose keys are process-wide defaults — and the
        reload applies it to the live session.

        Args:
            warnings: Collects what the reload had to reject or clamp, for the
                same reason ``reload_settings`` does — more so here, because
                this path *persists* the value first. Without it a client that
                sets ``rollback_snapshots_keep`` to ``0`` is told it succeeded,
                the ``0`` is written to disk, and the runtime quietly uses ``1``.
        """
        session = self.get(session_id)
        async with self._mutating_session(session):
            # Let the settings write finish even if the caller cancels while it takes the file lock.
            result = await finish_close(asyncio.create_task(asyncio.to_thread(self.set_config_option, key, value)))
            await self._reload_settings_locked(
                session,
                warnings=warnings,
                follow_process_model=_config_option(key).env_alias == MODEL_POINTER_ENV,
            )
        await asyncio.to_thread(self._refresh_default_settings)
        return result

    async def set_workspace(
        self,
        session_id: str,
        primary_cwd: str,
        *,
        warnings: list[Warning] | None = None,
        synchronize: Callable[[ManagedSession, WorkspaceUpdated], Awaitable[None]] | None = None,
    ) -> WorkspaceUpdated:
        """Change the session primary workspace cwd.

        Args:
            warnings: Collects the workspace notices the change publishes (an unreadable
                workspace list, a departure that could not be saved), as ``_start_host``
                does for new and load: no prompt stream is open to carry them.
        """
        session = self.get(session_id)
        cancels = session.cancels_requested
        preflight_stop = asyncio.Event()
        session.workspace_preflight_stops.add(preflight_stop)
        try:
            resolved_cwd = await _unless_stopped(
                preflight_stop, run_abandonable("icode-acp-workspace", _resolve_dir, primary_cwd), abandon=True
            )
        finally:
            session.workspace_preflight_stops.discard(preflight_stop)
        if (
            self._sessions.get(session_id) is not session
            or session.closing
            or session.cancels_requested != cancels
            or resolved_cwd is None
        ):
            raise AcpSessionError("Workspace update was cancelled.")
        async with self._mutating_session(session):
            if session.cancels_requested != cancels:
                raise AcpSessionError("Workspace update was cancelled.")
            stop = asyncio.Event()
            session.workspace_stop = stop
            try:
                command = WorkspaceChange(
                    primary_cwd=resolved_cwd,
                    session_id=session.session_id,
                    require_leave_confirmation=False,
                    stop=stop,
                )
                cancelled = None
                try:
                    result = await _unless_stopped(
                        stop, self._set_workspace_locked(session, command, warnings), abandon=False
                    )
                except asyncio.CancelledError as exc:
                    cancelled = exc
                    result = command.result
                self._sync_workspace_cwd(session)
                if result is not None and result.workspace_update is not None and synchronize is not None:
                    updated = result.workspace_update

                    async def synchronize_captured() -> None:
                        await synchronize(session, updated)

                    await finish_close(asyncio.create_task(synchronize_captured()))
                if cancelled is not None:
                    raise cancelled
                if result is None:
                    raise AcpSessionError("Workspace update was cancelled.")
                if result.error is not None:
                    raise _WorkspaceChangeError(replace(result.error, session_id=session.session_id))
                if result.workspace_update is None:
                    raise AcpSessionError("Workspace update failed.")
                return result.workspace_update
            finally:
                session.workspace_stop = None
                self._sync_workspace_cwd(session)

    @staticmethod
    def _sync_workspace_cwd(session: ManagedSession) -> None:
        """Read the committed cwd, including when post-install work was cancelled."""
        workspace = session.host.engine.workspace
        if workspace is not None:
            session.cwd = workspace.primary_cwd

    async def _set_workspace_locked(
        self, session: ManagedSession, command: WorkspaceChange, warnings: list[Warning] | None
    ) -> SessionTransitionResult:
        """Return every settled fact, including an install followed by an error."""
        bus = session.host.event_bus

        async def receive(event: Warning) -> None:
            if warnings is not None and (
                event.code in WORKSPACE_WARNING_CODES or event.code == "workspace_membership_saved_open_failed"
            ):
                warnings.append(event)

        await bus.subscribe(Warning, receive)
        try:
            await bus.publish(command)
        finally:
            await bus.unsubscribe(Warning, receive)
        result = command.result
        if result is None:
            raise AcpSessionError("Workspace update returned no result.")
        if result.error is None and result.workspace_update is None:
            raise AcpSessionError("Workspace update failed.")
        return result

    @contextlib.asynccontextmanager
    async def workspace_command_session(self, session: ManagedSession) -> AsyncGenerator[None]:
        # Runtime mutations may have to acquire prompt_lock to retire the host.
        async with self._mutating_session(session), session.prompt_lock:
            if self.get(session.session_id) is not session:
                raise AcpSessionError(f"ACP session is not active: {session.session_id}")
            yield

    async def run_workspace_command_locked(
        self, session: ManagedSession, command: WorkspaceCommand, *, warnings: list[Warning], cancels: int
    ) -> tuple[WorkspaceCommandReply, WorkspaceUpdated | None] | None:
        """Apply a workspace command under the session's runtime mutation lock.

        Returns None if Stop abandoned the command before it wrote or installed anything.
        """
        stop = asyncio.Event()
        session.workspace_stop = stop
        try:
            return await self._run_workspace_command(session, command, warnings=warnings, cancels=cancels, stop=stop)
        finally:
            session.workspace_stop = None

    async def _run_workspace_command(
        self,
        session: ManagedSession,
        command: WorkspaceCommand,
        *,
        warnings: list[Warning],
        cancels: int,
        stop: asyncio.Event,
    ) -> tuple[WorkspaceCommandReply, WorkspaceUpdated | None] | None:
        if session.cancels_requested != cancels:
            return None
        registry = self._state_store.workspace_registry
        if registry is None:
            return WorkspaceCommandReply((WORKSPACE_UPDATE_FAILED.bind(),), error=True), None
        current = _installed_workspace(session)
        if current is not None:
            session.shown_workspaces.setdefault(current.name.casefold(), current)
        if command.action == "new":
            reply = await _create_workspace_for_acp(registry, command.argument, session, current, stop)
        elif command.action == "switch" and not command.argument:
            snapshot = await _unless_stopped(
                stop, run_abandonable("icode-workspace-registry", registry.snapshot), abandon=True
            )
            if snapshot is None:
                return None
            if snapshot.error is not None:
                return WorkspaceCommandReply((snapshot.error.display_message,), error=True), None
            workspaces = tuple(item for item in snapshot.workspaces if not is_unspecified_workspace_name(item.name))
            session.shown_workspaces.update((item.name.casefold(), item) for item in workspaces)
            deleted = current is not None and snapshot.workspace(current.id) is None
            return list_workspaces(workspaces, current, current_deleted=deleted), None
        else:
            cwd, session_id = session.cwd, session.session_id
            has_messages = command.action == "switch" and bool(session.host.engine.history_messages)
            known = session.shown_workspaces.get(command.argument.casefold())

            def prepare() -> WorkspaceCommandReply:
                if command.action == "switch":
                    return select_workspace_for_acp(
                        registry,
                        command.argument,
                        current=current,
                        cwd=cwd,
                        session_id=session_id,
                        has_messages=has_messages,
                    )
                return manage_workspace(
                    registry,
                    command,
                    current=current,
                    cwd=cwd,
                    session_id=session_id,
                    shown=(known,) if known else None,
                )

            reply = await _unless_stopped(stop, run_abandonable("icode-workspace-command", prepare), abandon=True)
        if reply is None:
            return None
        if reply.change is None:
            session.remember_workspace(reply.observed_workspace)
            return reply, None
        # Creation writes a definition before joining it. A stop can still abandon the join.
        created = reply.created
        session.remember_workspace(created)
        change = replace(reply.change, stop=stop)
        edited = change.edit_workspace
        receipt_workspace = reply.observed_workspace or created or change.delete_workspace
        if edited is not None:
            receipt_workspace = edited.expected
        warning_start = len(warnings)
        if session.closing and not stop.is_set():
            stop.set()
        outcome = None
        try:
            if not stop.is_set():
                outcome = await _unless_stopped(
                    stop, self._set_workspace_locked(session, change, warnings), abandon=False
                )
            if outcome is not None and outcome.error is not None:
                raise _WorkspaceChangeError(replace(outcome.error, session_id=session.session_id))
            updated = outcome.workspace_update if outcome is not None else None
            if updated is None:
                return (WorkspaceCommandReply((WORKSPACE_CREATED.bind(name=created.name),)), None) if created else None
            session.remember_workspace(reply.observed_workspace)
            if command.action == "rename" and edited is not None:
                session.remember_workspace(replace(edited.expected, name=edited.name))
            session.remember_workspace(change.delete_workspace)
            if created is not None:
                reply = replace(reply, messages=(ACP_CREATED_AND_MOVED.bind(name=created.name),))
        except _WorkspaceChangeError as error:
            session.remember_workspace_receipt(receipt_workspace, error.error)
            # Keep the complete request diagnostic separate from workspace facts.
            saved = (WORKSPACE_CREATED.bind(name=reply.created.name),) if reply.created is not None else ()
            updated = outcome.workspace_update if outcome is not None else None
            return WorkspaceCommandReply(saved, error=True, diagnostic=error.error), updated
        finally:
            self._sync_workspace_cwd(session)
            for warning in warnings[warning_start:]:
                session.remember_workspace_receipt(receipt_workspace, warning)
        if (
            reply.created is not None
            and updated is not None
            and updated.workspace is not None
            and updated.workspace.id == reply.created.id
        ):
            reply = replace(reply, messages=(*reply.messages, ADD_REFERENCE_FOLDERS_HINT.bind()))
        return reply, updated

    async def close(self, session_id: str, *, expected: ManagedSession | None = None) -> None:
        """Close an active session, optionally only if it is the expected host."""
        async with self._saved_session_lock(session_id):
            session = self._sessions.get(session_id)
            if session is None or (expected is not None and session is not expected):
                return
            task = self._start_close_locked(session)
        await finish_close(task)

    async def _release_waits(self, session: ManagedSession) -> None:
        try:
            await session.host.cancel_current_turn()
        finally:
            await session.close_hook_confirmations()

    def _start_close_locked(self, session: ManagedSession) -> asyncio.Task[None]:
        session.begin_close()
        if session.close_task is None:
            session.close_task = asyncio.create_task(self._close_session(session))
        return session.close_task

    async def _close_session(self, session: ManagedSession) -> None:
        shutdown_succeeded = False

        async def shutdown() -> None:
            nonlocal shutdown_succeeded
            async with session.mutation_lock, session.prompt_lock:
                await session.shutdown()
                shutdown_succeeded = True

        try:
            try:
                await finish_close(asyncio.create_task(self.release_waits(session)))
            finally:
                await finish_close(asyncio.create_task(shutdown()))
        finally:
            await finish_close(asyncio.create_task(self._finish_close(session, shutdown_succeeded=shutdown_succeeded)))

    async def _finish_close(self, session: ManagedSession, *, shutdown_succeeded: bool) -> None:
        async with self._saved_session_lock(session.session_id):
            try:
                if session.delete_requested and shutdown_succeeded:
                    try:
                        await self._state_store.delete_session(session.session_id)
                    except Exception as exc:
                        session.delete_error = exc
            finally:
                try:
                    self.clear_cancellation_state(session.session_id)
                finally:
                    self._delete_claims.pop(session.session_id, None)
                    if self._sessions.get(session.session_id) is session:
                        self._sessions.pop(session.session_id)

    async def delete_session(self, *, cwd: str | None, session_id: str) -> None:
        """Claim deletion under the persisted-ID lock and join the unique close."""
        resolved_cwd = await run_abandonable("icode-acp-workspace", self._resolve_requested_cwd, cwd)
        canonical_id, meta = await self._resolve_session_meta(session_id)
        if canonical_id in self._delete_claims:
            raise AcpSessionError(f"ACP session is already being deleted: {canonical_id}")
        # Keep lock acquisition and directory validation cancellable; protect storage
        # deletion and its lock/claim ownership only once deletion is claimed.
        lock = self._saved_session_lock(canonical_id)
        await lock.acquire()
        lock_handed_off = False
        unloaded_task: asyncio.Task[None] | None = None
        close_task: asyncio.Task[None] | None = None
        session: ManagedSession | None = None
        try:
            if canonical_id in self._delete_claims:
                raise AcpSessionError(f"ACP session is already being deleted: {canonical_id}")
            session = self._sessions.get(canonical_id)
            active_cwd = _active_cwd(session) if session is not None else None
            installed = _installed_workspace(session) if session is not None else None
            build_generation = session.host.engine.build_generation if session is not None else None
            if session is not None:
                await self._validate_active_cwd(session, resolved_cwd)
            else:
                await run_abandonable("icode-acp-workspace", self._validate_saved_cwd, meta, resolved_cwd)
            if self._sessions.get(canonical_id) is not session or (
                session is not None
                and (
                    _active_cwd(session) != active_cwd
                    or _installed_workspace(session) != installed
                    or session.host.engine.build_generation != build_generation
                )
            ):
                raise AcpSessionError(f"ACP session changed before deletion: {canonical_id}")
            self._delete_claims[canonical_id] = session
            if session is None:

                async def finish_unloaded_delete() -> None:
                    try:
                        await self._state_store.delete_session(canonical_id)
                    finally:
                        try:
                            self.clear_cancellation_state(canonical_id)
                        finally:
                            self._delete_claims.pop(canonical_id, None)
                            lock.release()

                unloaded_task = asyncio.create_task(finish_unloaded_delete())
                lock_handed_off = True
            else:
                session.delete_requested = True
                close_task = self._start_close_locked(session)
        finally:
            if not lock_handed_off:
                lock.release()
        if unloaded_task is not None:
            await finish_close(unloaded_task)
            return
        if close_task is not None:
            await finish_close(close_task)
            if session is not None and session.delete_error is not None:
                raise session.delete_error

    async def shutdown(self) -> None:
        """Close every active session, even if the shutdown waiter is cancelled."""
        sessions = list(self._sessions.values())
        for session in sessions:
            session.begin_close()

        async def close_all() -> None:
            errors: list[Exception] = []
            for session in sessions:
                try:
                    await self.close(session.session_id, expected=session)
                except Exception as exc:
                    errors.append(exc)
            if errors:
                raise errors[0]

        await finish_close(asyncio.create_task(close_all()))

    def _resolve_requested_cwd(self, cwd: str | None) -> str:
        if cwd is None:
            if self._process_cwd is not None:
                if not os.path.isdir(self._process_cwd):
                    msg = f"working directory no longer exists: {json_text(self._process_cwd)}"
                    raise AcpSessionError(msg)
                return self._process_cwd
            msg = "cwd is required when this ACP process was not started with --workdir."
            raise AcpSessionError(msg)
        return _resolve_dir(cwd)

    async def _resolve_session_meta(self, session_id: str) -> tuple[str, ChatSessionMeta]:
        raw = (session_id or "").strip()
        if not raw:
            msg = "session_id is required."
            raise AcpSessionError(msg)
        sessions = cast(list[ChatSessionMeta], await self._state_store.list_sessions(kind="chat"))
        normalized = raw.replace("-", "").lower()
        if len(normalized) <= SESSION_SHORT_ID_LEN:
            matches = [meta for meta in sessions if session_short_id(meta.session_id).lower() == normalized]
        else:
            matches = [
                meta
                for meta in sessions
                if meta.session_id == raw or meta.session_id.replace("-", "").lower() == normalized
            ]
        if len(matches) == 1:
            return matches[0].session_id, matches[0]
        if len(matches) > 1:
            raise AcpSessionError(f"Session id '{raw}' is ambiguous.")
        raise AcpSessionError(f"Session not found: {raw}")

    async def _meta_resolved_from_recovery(self, session_id: str, meta: ChatSessionMeta) -> bool:
        """Return whether lock-aware listing metadata came from the recovery sidecar."""
        primary_meta = await self._state_store.load_session_meta(session_id, prefer_recovery=False)
        if primary_meta is None:
            return True
        return meta.updated_at > primary_meta.updated_at

    def _resolve_active_session(self, session_id: str) -> ManagedSession | None:
        """Resolve a registered host without consulting persisted session listings."""
        raw = (session_id or "").strip()
        if not raw:
            msg = "session_id is required."
            raise AcpSessionError(msg)
        direct = self._sessions.get(raw)
        if direct is not None:
            return self._reject_closing(direct)
        normalized = raw.replace("-", "").lower()
        if len(normalized) <= SESSION_SHORT_ID_LEN:
            matches = [
                session
                for session in self._sessions.values()
                if session_short_id(session.session_id).lower() == normalized
            ]
        else:
            matches = [
                session
                for session in self._sessions.values()
                if session.session_id == raw or session.session_id.replace("-", "").lower() == normalized
            ]
        if len(matches) == 1:
            return self._reject_closing(matches[0])
        if len(matches) > 1:
            raise AcpSessionError(f"Session id '{raw}' is ambiguous.")
        return None

    @staticmethod
    def _reject_closing(session: ManagedSession) -> ManagedSession:
        """Refuse to hand out a session that a close/delete is tearing down.

        A closing session stays in the map only while pending waits drain.
        Returning it would report a successful reuse for a session about to
        shut down — and callers must not treat it as inactive and fall
        through to a fresh load either: that would overwrite the live map
        entry the in-flight teardown is about to pop, so the teardown would
        shut down the replacement. Raising is the only safe answer until the
        teardown finishes.
        """
        if session.closing:
            msg = f"ACP session is closing: {session.session_id}"
            raise AcpSessionError(msg)
        return session

    def _validate_saved_cwd(
        self, meta: ChatSessionMeta, requested_cwd: str, *, snapshot: RegistrySnapshot | None = None
    ) -> Workspace | None:
        snapshot = store_workspace_snapshot(self._state_store) if snapshot is None else snapshot
        workspace = snapshot.session_workspace(meta.session_id)
        saved_cwd = _catalog_cwd(meta.primary_cwd, workspace)
        if not saved_cwd:
            msg = (
                f"Session '{session_short_id(meta.session_id)}' has no saved cwd metadata and cannot be loaded "
                "over ACP."
            )
            raise AcpSessionError(msg)
        resolved = resolve_workspace_directory(saved_cwd) if workspace is not None else saved_cwd
        if resolved is None or not os.path.isdir(resolved):
            if workspace is not None:
                raise AcpSessionError(str(MissingWorkspacePrimary(saved_cwd, workspace_name=workspace.name)))
            msg = (
                f"working directory of session '{session_short_id(meta.session_id)}' no longer exists: "
                f"{json_text(saved_cwd)}"
            )
            raise AcpSessionError(msg)
        if not _workspace_cwd_matches(resolved, requested_cwd, has_workspace=workspace is not None):
            logger.warning(
                "ACP session load cwd mismatch for %s: saved cwd %s requested cwd %s",
                session_short_id(meta.session_id),
                saved_cwd,
                requested_cwd,
            )
            msg = f"Session '{session_short_id(meta.session_id)}' belongs to a different workspace."
            raise AcpSessionError(msg)
        return workspace

    async def _validate_active_cwd(self, session: ManagedSession, requested_cwd: str) -> Workspace | None:
        workspace = _installed_workspace(session)
        session_cwd = _active_cwd(session)
        build_generation = session.host.engine.build_generation
        cwd = _catalog_cwd(session_cwd, workspace)
        matches = await run_abandonable(
            "icode-acp-workspace", _workspace_cwd_matches, cwd, requested_cwd, has_workspace=workspace is not None
        )
        if (
            self._sessions.get(session.session_id) is not session
            or _active_cwd(session) != session_cwd
            or _installed_workspace(session) != workspace
            or session.host.engine.build_generation != build_generation
        ):
            raise AcpSessionError(f"ACP session changed during directory validation: {session.session_id}")
        if matches:
            return workspace
        logger.warning(
            "ACP active session load cwd mismatch for %s: active cwd %s requested cwd %s",
            session_short_id(session.session_id),
            cwd,
            requested_cwd,
        )
        msg = (
            f"Session '{session_short_id(session.session_id)}' belongs to cwd '{cwd}', "
            f"not requested cwd '{requested_cwd}'."
        )
        raise AcpSessionError(msg)

    def _session_loaded_settings(self, cwd: str) -> LoadedSettings:
        """Derive one session's settings under its own project trust domain.

        The manager's base settings are deliberately workdir-free — a
        manager-level project layer would leak one session's trust decisions
        into every other — so each session re-loads with its resolved cwd as
        the project root. Everything process-wide still flows from the base:
        RESTART values are held at what this process is running on, the
        command line keeps the credit for what it decided, and the launch-time
        ``--ask-user-timeout`` is carried across as the CLI layer it is, since
        a re-read of the environment cannot produce it. Under the global
        settings lock so the base read cannot straddle a concurrent write's
        document/publish gap.
        """
        with self._global_settings_lock:
            base = self._loaded_settings
            candidate = load_settings(
                workdir=Path(cwd),
                eval_context=EvalContext(
                    frontend_default_max_transient_retries=base.settings.frontend_default_max_transient_retries
                ),
            )
            candidate = _past_stale_seeded_pointer(candidate)
            loaded, _deferred = route_restart_settings(reattribute_command_line(candidate, base), base)
            return loaded.overlay(Source.CLI, ask_user_timeout_seconds=base.settings.ask_user_timeout_seconds)

    def _refresh_default_settings(self, *, strict: bool = False) -> None:
        # Read, route and publish as one step. Every writer refreshes after its
        # own write, so serializing this makes the last refresh to publish also
        # the last to read — without the lock, two clients configuring two
        # sessions at once can have the slower one publish a snapshot taken
        # before the faster one's write, and every session created afterwards
        # runs on settings that are on disk but not in this manager. Taken here
        # rather than only at the write sites because a reload refreshes too.
        with self._global_settings_lock:
            # The launch-time ``--ask-user-timeout`` is a CLI value, not something a
            # settings reload can produce, so it is carried across as the
            # layer it came from rather than folded into the new load.
            timeout = self._loaded_settings.settings.ask_user_timeout_seconds
            # RESTART routing applies to future sessions too: one process, one
            # value, so a host built after this refresh must not act on a value
            # the already-running hosts cannot. The deferred keys need no report
            # here — the session that triggered the refresh had its own reload,
            # which already said so on its bus.
            #
            # Strict after a full reload: an unreadable file then raises, leaving
            # the defaults as they were. That read's model is for the session that
            # asked; these defaults say what a new session will get.
            if strict:
                load_settings(manual_reload=True, session_scoped_model=True)
            fresh = _past_stale_seeded_pointer(load_settings())
            loaded, _deferred = route_restart_settings(fresh, self._loaded_settings)
            self._loaded_settings = loaded.overlay(Source.CLI, ask_user_timeout_seconds=timeout)


def _past_stale_seeded_pointer(loaded: LoadedSettings) -> LoadedSettings:
    """Let the file's current model through a pointer that startup seeded from an older version of it.

    Startup parks the file's model in the process pointer, credited to the file,
    and the pointer outranks the file on every later load. A session built after
    the file changed would start on what it used to say, so it takes the file's
    value now and keeps it until a process-wide model choice is made.
    A pointer from any other source (a shell export, a process-wide selection)
    is a real choice and stands, as it does when the file cannot be read.
    """
    origin = loaded.source_for(MODEL_POINTER_KEY)
    value = loaded.file_model
    if origin.layer is not Source.USER or loaded.document_error is not None or loaded.settings.model_profile == value:
        return loaded
    settled = SessionDefaultModel(
        value, origin if value else SettingOrigin(layer=Source.DEFAULT), model_selection_revision()
    )
    return replace(
        loaded,
        settings=replace(loaded.settings, model_profile=value),
        provenance={**loaded.provenance, MODEL_POINTER_KEY: settled.origin},
        session_default_model=settled,
    )


def _report_line(line: MessageRef) -> dict[str, JsonValue] | None:
    """One line of a full reload's summary, saying what an ACP server does rather than what the TUI does."""
    key = line.definition.key
    if key == "controls.reload_done":
        message = "Reloaded settings, profiles, memory, skills, hooks and MCP servers."
    elif key == "controls.reload_next_launch":
        keys = format_message(line).partition(": ")[2]
        message = f"Not used for new sessions, which start with the agent and approval mode this server was launched with: {keys}"
    elif key == "controls.reload_applied":
        # The TUI's list of what took effect includes what only the TUI uses.
        return None
    elif key == "controls.settings_restart_required":
        # Some of these only the TUI reads, and restarting this server applies nothing to them.
        keys = format_message(line).partition(": ")[2].removesuffix(".")
        message = f"Not applied by this reload: {keys}"
    else:
        message = format_message(line)
    return {"key": key, "message": message}


def _mcp_overlay(
    servers: list[acp_schema.HttpMcpServer | acp_schema.SseMcpServer | acp_schema.McpServerStdio] | None,
) -> list[MCPServerConfig]:
    configs: list[MCPServerConfig] = []
    for server in servers or []:
        if isinstance(server, acp_schema.HttpMcpServer):
            configs.append(
                MCPServerConfig(
                    name=server.name,
                    transport="http",
                    url=server.url,
                    headers={header.name: header.value for header in server.headers},
                    resolve_header_templates=False,
                )
            )
            continue
        if isinstance(server, acp_schema.SseMcpServer):
            msg = f"SSE MCP servers are not supported by {APP_DISPLAY_NAME} ACP phase 1."
            raise AcpSessionError(msg)
        if isinstance(server, acp_schema.McpServerStdio):
            msg = f"Client-supplied stdio MCP servers are not supported by {APP_DISPLAY_NAME} ACP phase 1."
            raise AcpSessionError(msg)
        msg = f"Unsupported MCP server type: {type(server).__name__}"
        raise AcpSessionError(msg)
    return configs


async def _shutdown_after_failed_start(
    host: ChrysSessionHost, title_updater: SessionTitleUpdater | None = None
) -> None:
    try:
        await host.shutdown()
    except Exception:
        logger.exception("Error shutting down ACP session host after failed startup")
    if title_updater is not None:
        with contextlib.suppress(Exception):
            await title_updater.shutdown()


def _resolve_dir(path: str, *, allow_missing: bool = False) -> str:
    """*allow_missing* returns an absent absolute path as given, for its caller to skip."""
    # A folder name may begin or end with spaces; only a blank path means none.
    raw = path or ""
    if not raw.strip():
        msg = "cwd is required."
        raise AcpSessionError(msg)
    expanded = Path(raw).expanduser()
    if not expanded.is_absolute():
        # ACP requires absolute paths. Resolving a relative path against the ACP
        # server's process cwd would silently bind the session to the wrong
        # workspace, so reject it instead of guessing.
        msg = f"path must be absolute: {raw}"
        raise AcpSessionError(msg)
    try:
        resolved = expanded.resolve(strict=True)
    except FileNotFoundError:
        if allow_missing:
            return os.fspath(expanded)
        msg = f"cwd does not exist: {json_text(raw)}"
        raise AcpSessionError(msg) from None
    except NotADirectoryError:
        msg = f"cwd does not exist: {json_text(raw)}"
        raise AcpSessionError(msg) from None
    except OSError:
        msg = f"cwd is not accessible: {json_text(raw)}"
        raise AcpSessionError(msg) from None
    if not resolved.is_dir():
        msg = f"cwd is not a directory: {resolved}"
        raise AcpSessionError(msg)
    return os.fspath(resolved)


def _same_dir(left: str, right: str) -> bool:
    if not left or not right:
        return False
    try:
        return Path(left).expanduser().resolve(strict=True) == Path(right).expanduser().resolve(strict=True)
    except OSError:
        return False


def _catalog_cwd(saved_cwd: str, workspace: Workspace | None) -> str:
    return workspace.primary_cwd if workspace is not None else saved_cwd


def _workspace_cwd_matches(left: str, right: str, *, has_workspace: bool) -> bool:
    if has_workspace:
        return same_directory(left, right, realpath_fallback=True)
    return _same_dir(left, right)


def _workspace_from_dirs(
    primary_cwd: str, additional_directories: list[str] | None, *, keep_missing: bool = False
) -> Workspace:
    """*keep_missing* passes absent folders on, so opening skips them with its usual warning."""
    dirs = [WorkingDir(path=primary_cwd, is_primary=True)]
    for path in additional_directories or []:
        resolved = _resolve_dir(path, allow_missing=keep_missing)
        # An absent folder is never the primary, so it is always passed on.
        if not _same_dir(resolved, primary_cwd):
            dirs.append(WorkingDir(path=resolved))
    return Workspace(primary_cwd=primary_cwd, working_dirs=dirs)


def _agent_profile_directory() -> Path:
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir / "agents"


def _model_profile_directory() -> Path:
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir / "models"


def _model_profile_save_target(profile_id: str, source_paths: list[Path]) -> Path | None:
    try:
        profile_id.encode("utf-8")
    except UnicodeEncodeError:
        target_dir = _model_profile_directory()
        for candidate in reversed(source_paths):
            if candidate.parent == target_dir:
                return candidate
    return None


def _agent_profile_from_data(data: dict[str, object]) -> AgentProfile:
    with tempfile.TemporaryDirectory(prefix="chrys-agent-profile-") as temp_dir:
        _safe_profile_file_stem(data.get("name", "profile"), field_name="agent profile name")
        path = Path(temp_dir) / "profile.yaml"
        path.write_text(dump_yaml(data), encoding="utf-8")
        return load_agent_profile_from_yaml(path)


def _model_profile_from_data(data: dict[str, object]) -> ModelProfile:
    with tempfile.TemporaryDirectory(prefix="chrys-model-profile-") as temp_dir:
        _safe_profile_file_stem(data.get("id", "model"), field_name="model profile id")
        path = Path(temp_dir) / "model.yaml"
        path.write_text(dump_yaml(data), encoding="utf-8")
        return load_model_profile_from_yaml(path)


def _mcp_config_from_data(data: dict[str, object]) -> MCPServerConfig:
    payload = dict(data)
    if "name" not in payload:
        msg = "MCP server name is required."
        raise AcpSessionError(msg)
    transport = payload.get("transport")
    if transport == "stdio":
        msg = f"Client-supplied stdio MCP servers are not supported by {APP_DISPLAY_NAME} ACP."
        raise AcpSessionError(msg)
    if transport != "http":
        msg = "mcp/test supports HTTP MCP servers only."
        raise AcpSessionError(msg)
    # ACP client-supplied headers must stay literal; profile-owned YAML is the
    # only MCP path that resolves {{ENV_VAR}} templates.
    payload["resolve_header_templates"] = False
    agent = _agent_profile_from_data(
        {
            "name": "MCP Test",
            "id": "mcp-test",
            "tools": {"mcp": [payload]},
        }
    )
    if not agent.tools.mcp:
        msg = "MCP server config is invalid."
        raise AcpSessionError(msg)
    return agent.tools.mcp[0]


def _config_setting_fields() -> dict[str, str]:
    """Map each supported setting key to its ``Settings`` attribute name."""
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.spec import field_names_by_key

    names = field_names_by_key(Settings)
    return {option.setting_key: names[option.setting_key] for option in _SUPPORTED_CONFIG_OPTIONS}


def _config_display_value(stored: object) -> str:
    """Render a stored value the way the wire protocol always has: as text."""
    if stored is None or stored == "":
        return ""
    if stored is True or stored is False:
        return "1" if stored else "0"
    return str(stored)


def _config_option_wire_value(option: AcpConfigOption, stored: object) -> str:
    text = _config_display_value(stored)
    if text and option.logical_key in _MODEL_PROFILE_CONFIG_KEYS:
        return wire_profile_id(text)
    return text


def _config_option(key: str) -> AcpConfigOption:
    normalized = key.strip()
    for option in _SUPPORTED_CONFIG_OPTIONS:
        if normalized in (option.logical_key, option.env_alias):
            return option
    msg = f"Unsupported config option: {key}"
    raise AcpSessionError(msg)


def _decode_cursor(cursor: str | None) -> int:
    if not cursor:
        return 0
    try:
        return max(0, int(cursor))
    except ValueError as exc:
        msg = f"Invalid cursor: {cursor}"
        raise AcpSessionError(msg) from exc


def _session_extra_dirs(meta: ChatSessionMeta) -> list[str]:
    # meta.working_dirs stores the full workspace list, which includes the primary
    # cwd for ACP multi-dir sessions. ``cwd`` already carries it, so the additional
    # roots are everything except the primary.
    return [d for d in meta.working_dirs if not _same_dir(d, meta.primary_cwd)]


def _extra_dirs_match(requested: list[str], roots: list[str]) -> bool:
    """Exact, ordered match of a session's additional roots against a request."""
    return len(requested) == len(roots) and all(
        _same_dir(req, have) for req, have in zip(requested, roots, strict=True)
    )


def list_workspaces(
    workspaces: tuple[Workspace, ...], current: Workspace | None, *, current_deleted: bool
) -> WorkspaceCommandReply:
    rows = [
        (ACP_CURRENT_LIST_ENTRY if current is not None and current.id == item.id else ACP_LIST_ENTRY).bind(
            name=item.name, path=DisplayPath(item.primary_cwd)
        )
        for item in workspaces
    ]
    if current is not None and current_deleted:
        rows.insert(0, ACP_CURRENT_DELETED_LIST_ENTRY.bind(name=current.name, path=DisplayPath(current.primary_cwd)))
    rows.append((ACP_CURRENT_UNSPECIFIED if current is None else UNSPECIFIED).bind())
    return WorkspaceCommandReply((*rows, ACP_LIST_FOOTER.bind()), list_count=len(rows))


def select_workspace_for_acp(
    registry: WorkspaceRegistry,
    name: str,
    *,
    current: Workspace | None,
    cwd: str,
    session_id: str,
    has_messages: bool,
) -> WorkspaceCommandReply:
    """Switch the workspace in the editor's existing working directory."""
    snapshot = registry.snapshot()
    if snapshot.error is not None:
        return WorkspaceCommandReply((snapshot.error.display_message,), error=True)
    saved_id = snapshot.workspace_id_for_session(session_id)
    if is_unspecified_workspace_name(name):
        change = (
            workspace_change(None, session_id)
            if current is not None
            else WorkspaceChange(workspace_operation=WorkspaceOperation.ALIGN_MEMBERSHIP, session_id=session_id)
            if saved_id is not None
            else None
        )
        return WorkspaceCommandReply((ACP_MOVED_TO_UNSPECIFIED.bind(),), change)
    try:
        target = find_workspace_by_name(snapshot, name)
    except WorkspaceRegistryError as error:
        return WorkspaceCommandReply((error.display_message,), error=True)
    if current is not None and current.id == target.id:
        change = (
            WorkspaceChange(
                workspace_operation=WorkspaceOperation.ALIGN_MEMBERSHIP, workspace_id=current.id, session_id=session_id
            )
            if saved_id != target.id
            else None
        )
        return WorkspaceCommandReply(
            (ACP_ALREADY_IN_WORKSPACE.bind(name=target.name),), change, observed_workspace=target
        )
    if (missing := target.missing_primary()) is not None:
        return WorkspaceCommandReply(
            (NAMED_PRIMARY_MISSING.bind(name=target.name, path=DisplayPath(missing)),),
            error=True,
            observed_workspace=target,
        )
    if not same_directory(cwd, target.primary_cwd):
        return WorkspaceCommandReply(
            (ACP_OPEN_PRIMARY_IN_EDITOR.bind(name=target.name, path=DisplayPath(target.primary_cwd)),),
            observed_workspace=target,
        )
    message = ACP_MOVED_WITH_HISTORY if has_messages else ACP_MOVED
    confirmation = WorkspaceConfirmation.capture(current.id if current is not None else None, cwd)
    return WorkspaceCommandReply(
        (message.bind(name=target.name),),
        workspace_change(target.id, session_id, confirmation=confirmation),
        observed_workspace=target,
    )


async def _create_workspace_for_acp(
    registry: WorkspaceRegistry,
    name: str,
    session: ManagedSession,
    current: Workspace | None,
    stop: asyncio.Event,
) -> WorkspaceCommandReply | None:
    cwd = session.cwd

    def prepare() -> WorkspaceConfirmation:
        registry.check_folders(cwd, (), new=True)
        return WorkspaceConfirmation.capture(current.id if current is not None else None, cwd)

    def write() -> Workspace | None:
        if stop.is_set() or session.closing:
            return None
        return registry.create(name, cwd, try_lock=True, folders_checked=True)

    try:
        confirmation = await _unless_stopped(stop, run_abandonable("icode-workspace-folders", prepare), abandon=True)
        if confirmation is None:
            return None
        created = await retry_workspace_write(write)
    except WorkspaceRegistryError as error:
        return WorkspaceCommandReply((error.display_message,), error=True)
    if created is None:
        return None
    return WorkspaceCommandReply(
        (), workspace_change(created.id, session.session_id, confirmation=confirmation), created=created
    )


async def _unless_stopped[T](stop: asyncio.Event, work: Coroutine[Any, Any, T], *, abandon: bool) -> T | None:
    """Run a step of a workspace command; return None when Stop ended it.

    With *abandon*, Stop cancels the step here; otherwise the step itself decides
    (the engine cancels it on Stop only before a write or install).
    """
    task = asyncio.ensure_future(work)
    stopped = asyncio.ensure_future(stop.wait()) if abandon else None
    try:
        await asyncio.wait([step for step in (task, stopped) if step is not None], return_when=asyncio.FIRST_COMPLETED)
    finally:
        if stopped is not None:
            stopped.cancel()
        # Cancelling this command, or Stop with *abandon*, ends the step with it.
        if not task.done():
            task.cancel()
        await asyncio.gather(*(step for step in (task, stopped) if step is not None), return_exceptions=True)
    # A read and Stop ready in the same turn: Stop wins.
    if abandon and stop.is_set():
        return None
    return None if task.cancelled() else task.result()


def _installed_workspace(session: ManagedSession) -> Workspace | None:
    workspace = session.host.engine.workspace
    return workspace if workspace is not None and workspace.id else None


def _active_cwd(session: ManagedSession) -> str:
    workspace = session.host.engine.workspace
    return workspace.primary_cwd if workspace is not None and workspace.primary_cwd else session.cwd


def _english_error_with_hint(error: Error | Warning, *, fallback: str) -> str:
    message = error.message or error.code or fallback
    if error.display_hint is None:
        return message
    return with_display_hint(message, format_message(error.display_hint), render=format_message)


def _reference_paths(workspace: Workspace) -> list[str]:
    return [row.path for row in workspace.working_dirs if not row.is_primary]


def _reference_roots(workspace: Workspace, paths: list[str]) -> list[str]:
    primary = resolve_workspace_directory(workspace.primary_cwd) or workspace.primary_cwd
    return [
        resolved
        for path in paths
        if (resolved := resolve_workspace_directory(path)) is not None and not same_directory(resolved, primary)
    ]


def _workspace_extra_dirs_match(requested: list[str], workspace: Workspace) -> bool:
    installed = _reference_paths(workspace)
    if requested == installed:
        return True
    # Accept equivalent spellings of installed paths, including an explicitly supplied primary.
    if not all(os.path.isabs(path) and resolve_workspace_directory(path) is not None for path in requested):
        return False
    wanted, saved = (
        _reference_roots(workspace, requested),
        [root for root in installed if not same_directory(root, workspace.primary_cwd)],
    )
    return len(wanted) == len(saved) and all(
        same_directory(path, root) for path, root in zip(wanted, saved, strict=True)
    )


def _session_info(meta: ChatSessionMeta, cwd: str, roots: list[str]) -> acp_schema.SessionInfo:
    return acp_schema.SessionInfo(
        sessionId=json_text(meta.session_id),
        cwd=json_text(cwd),
        title=json_text(meta.display_title) or None,
        updatedAt=meta.updated_at.isoformat(),
        additionalDirectories=[json_text(root) for root in roots] if roots else None,
        field_meta=to_json_object(
            {
                "agent_profile": meta.agent_profile,
                "agent_display_name": meta.agent_display_name,
                "message_count": meta.message_count,
                "model_provider": meta.model_provider,
                "model_api_style": meta.model_api_style,
                "model_id": meta.model_id,
            }
        ),
    )


def _agent_profile_info(profile: AgentProfile, *, builtin: bool) -> dict[str, object]:
    return {
        "id": profile.id,
        "name": profile.name,
        "displayName": profile.display_name,
        "description": profile.description,
        "subAgentOnly": profile.sub_agent_only,
        "builtin": builtin,
    }


def _agent_profile_reset_comparison_dict(profile: AgentProfile) -> dict[str, Any]:
    """Serialize after normalizing the order-insensitive Skills extension list."""
    normalized = deepcopy(profile)
    normalized.skills.script_extensions = sorted(normalized.skills.script_extensions)
    data = agent_profile_to_dict(normalized)
    data.pop("instructions", None)
    if isinstance(compaction := data.get("compaction"), dict):
        compaction.pop("last_words_template", None)
        if not compaction:
            data.pop("compaction")
    return data


_MASK = "***"


def _is_string_object_dict(value: object) -> TypeGuard[dict[str, object]]:
    """Narrow ACP JSON objects, whose keys are necessarily strings."""
    return isinstance(value, dict) and all(isinstance(key, str) for key in value)


def _iter_profile_mcp_servers(data: dict[str, object]) -> list[dict[str, object]]:
    raw_tools = data.get("tools")
    if not _is_string_object_dict(raw_tools):
        return []
    tools = raw_tools
    servers = tools.get("mcp")
    if not isinstance(servers, list):
        return []
    return [server for server in servers if _is_string_object_dict(server)]


def _redact_agent_profile_secrets(data: dict[str, object]) -> dict[str, object]:
    """Mask MCP and ACP launch secrets, mirroring model-profile api_key masking."""
    for server in _iter_profile_mcp_servers(data):
        for field_name in ("headers", "env"):
            mapping = server.get(field_name)
            if isinstance(mapping, dict):
                server[field_name] = {key: (_MASK if value else value) for key, value in mapping.items()}
    raw_acp = data.get("acp")
    if _is_string_object_dict(raw_acp):
        acp = raw_acp
        env = acp.get("env")
        if isinstance(env, dict):
            acp["env"] = dict.fromkeys(env, _MASK)
        args = acp.get("args")
        if isinstance(args, list):
            acp["args"] = [_MASK for _value in args]
        options = acp.get("config_options")
        if isinstance(options, dict):
            acp["config_options"] = {
                key: (_MASK if isinstance(value, str) else value) for key, value in options.items()
            }
    return data


@dataclass(frozen=True)
class _McpMaskRestoration:
    restored_keys: frozenset[tuple[int, str, str]] = frozenset()
    ambiguous_names: frozenset[str] = frozenset()


def _restore_masked_mcp_secrets(data: dict[str, object], existing: AgentProfile) -> _McpMaskRestoration:
    """Replace masked ("***") MCP header/env values with the stored originals."""
    prior_by_name: dict[str, list[MCPServerConfig]] = {}
    for server in existing.tools.mcp:
        prior_by_name.setdefault(server.name, []).append(server)
    incoming_servers = _iter_profile_mcp_servers(data)
    incoming_counts: Counter[str] = Counter()
    for server in incoming_servers:
        server_name = server.get("name")
        if isinstance(server_name, str):
            incoming_counts[server_name] += 1
    restored: set[tuple[int, str, str]] = set()
    ambiguous_names: set[str] = set()
    for index, server in enumerate(incoming_servers):
        server_name = server.get("name")
        if not isinstance(server_name, str):
            continue
        prior_matches = prior_by_name.get(server_name)
        if not prior_matches:
            continue
        if len(prior_matches) != 1 or incoming_counts[server_name] != 1:
            ambiguous_names.add(server_name)
            continue
        prior = prior_matches[0]
        for key in _restore_masked_values(server.get("headers"), prior.headers):
            restored.add((index, "headers", key))
        for key in _restore_masked_values(server.get("env"), prior.env):
            restored.add((index, "env", key))
    return _McpMaskRestoration(frozenset(restored), frozenset(ambiguous_names))


def _restore_masked_values(incoming: object, prior: dict[str, str]) -> set[str]:
    if not _is_string_object_dict(incoming):
        return set()
    incoming_values = incoming
    restored: set[str] = set()
    for key, value in incoming_values.items():
        if value == _MASK and key in prior:
            incoming_values[key] = prior[key]
            restored.add(key)
    return restored


@dataclass(frozen=True)
class _AcpMaskRestoration:
    """Which masked ACP fields were restored from the stored profile.

    The unresolved-mask rejection must skip restored keys: a restored value can
    legitimately EQUAL the mask when the stored secret is the literal ``***``.
    """

    args_restored: bool = False
    args_were_masked: bool = False
    """True when the stored profile has a non-empty args list, i.e. the read
    that produced this write masked every element — any leftover mask in an
    edited list is then a placeholder, never literal user input."""
    env_keys: frozenset[str] = frozenset()
    option_keys: frozenset[str] = frozenset()


def _restore_masked_acp_secrets(data: dict[str, object], existing: AgentProfile) -> _AcpMaskRestoration:
    """Restore masks only where ACP fields retain an unambiguous identity."""
    raw_incoming = data.get("acp")
    prior = existing.acp
    if not _is_string_object_dict(raw_incoming) or prior is None:
        return _AcpMaskRestoration()
    incoming = raw_incoming
    env_keys: set[str] = set()
    raw_env = incoming.get("env")
    if _is_string_object_dict(raw_env):
        env = raw_env
        for key, value in env.items():
            if value == _MASK and key in prior.env:
                env[key] = prior.env[key]
                env_keys.add(key)
    option_keys: set[str] = set()
    raw_options = incoming.get("config_options")
    if _is_string_object_dict(raw_options):
        options = raw_options
        for key, value in options.items():
            prior_value = prior.config_options.get(key)
            if value == _MASK and isinstance(prior_value, str):
                options[key] = prior_value
                option_keys.add(key)
    args = incoming.get("args")
    args_restored = False
    if isinstance(args, list) and len(args) == len(prior.args) and all(value == _MASK for value in args):
        incoming["args"] = list(prior.args)
        args_restored = True
    return _AcpMaskRestoration(args_restored, bool(prior.args), frozenset(env_keys), frozenset(option_keys))


def _reject_unresolved_masked_mcp_secrets(
    data: dict[str, object],
    *,
    restoration: _McpMaskRestoration | None = None,
) -> None:
    restoration = restoration or _McpMaskRestoration()
    for index, server in enumerate(_iter_profile_mcp_servers(data)):
        raw_name = server.get("name")
        name = raw_name or "<unnamed>"
        for field_name in ("headers", "env"):
            mapping = server.get(field_name)
            if not isinstance(mapping, dict):
                continue
            for key, value in mapping.items():
                if value == _MASK and (index, field_name, key) not in restoration.restored_keys:
                    if isinstance(raw_name, str) and raw_name in restoration.ambiguous_names:
                        msg = (
                            f"MCP server {name!r} {field_name}.{key} is still masked because "
                            "multiple MCP servers share that name; give each server a unique name "
                            "and re-enter the secret."
                        )
                    else:
                        msg = (
                            f"MCP server {name!r} {field_name}.{key} is still masked; "
                            "re-enter the secret after renaming or adding the server."
                        )
                    raise AcpSessionError(msg)


def _reject_unresolved_masked_acp_secrets(
    data: dict[str, object],
    *,
    restoration: _AcpMaskRestoration | None = None,
) -> None:
    restoration = restoration or _AcpMaskRestoration()
    acp = data.get("acp")
    if not isinstance(acp, dict):
        return
    args = acp.get("args")
    if isinstance(args, list) and not restoration.args_restored:
        msg = (
            "ACP args still contain masked values; after editing the positional list, "
            "resubmit the complete unmasked argument list."
        )
        # After a masked read of a non-empty stored list, positional identity
        # is lost the moment the list is edited: ANY leftover mask (e.g.
        # ["***", "***", "--verbose"]) is a placeholder whose acceptance would
        # silently persist the literal mask over the stored secrets.
        if restoration.args_were_masked and any(value == _MASK for value in args):
            raise AcpSessionError(msg)
        # Without a masked read (new profile, rename, empty stored list) a
        # mask can only be literal user input; reject only the fully-masked
        # placeholder shape.
        if args and all(value == _MASK for value in args):
            raise AcpSessionError(msg)
    for field_name, restored_keys in (("env", restoration.env_keys), ("config_options", restoration.option_keys)):
        mapping = acp.get(field_name)
        if not isinstance(mapping, dict):
            continue
        for key, value in mapping.items():
            if value == _MASK and key not in restored_keys:
                msg = f"ACP {field_name}.{key} is still masked; re-enter the secret after renaming or adding it."
                raise AcpSessionError(msg)


def _safe_profile_file_stem(value: object, *, field_name: str) -> str:
    if not isinstance(value, str):
        msg = f"{field_name} must be a string."
        raise AcpSessionError(msg)
    stem = value.strip()
    if not stem:
        msg = f"{field_name} is required."
        raise AcpSessionError(msg)
    if not is_filename_safe_profile_name(stem):
        msg = f"{field_name} must be a filename-safe value, not a path."
        raise AcpSessionError(msg)
    return stem


def _model_profile_info(profile: ModelProfile) -> dict[str, object]:
    return {
        "id": wire_profile_id(profile.id),
        "name": profile.name,
        "provider": profile.provider,
        "apiStyle": profile.api_style,
        "modelId": profile.model_id,
        "maxContextTokens": profile.max_context_tokens,
        "stream": profile.stream,
        "vision": profile.vision,
    }


def jsonable_dataclass(value: object) -> dict[Any, Any]:
    if is_dataclass(value):
        if isinstance(value, type):
            # Match dataclasses.asdict's existing class-vs-instance failure.
            raise TypeError("asdict() should be called on dataclass instances")
        return asdict(value)
    if isinstance(value, dict):
        return value
    return {}


def _rollback_file_details(result: RollbackResult) -> str:
    outcomes = {
        RestoreOutcome.APPLIED: "restored",
        RestoreOutcome.NOOP: "already matched",
        RestoreOutcome.FAILED: "failed",
    }
    lines = [
        f"{row.path}: {outcomes[row.outcome]}" + (f" — {row.reason}" if row.reason else "")
        for row in result.restore_results
    ]
    for path, reason in result.exclusions:
        label = exclusion_reason_label(reason)
        lines.append(f"{path}: excluded — {format_message(label) if isinstance(label, MessageRef) else label}")
    lines.extend(f"{path}: left unchanged" for path in result.untouched_paths)
    lines.extend(str(warning) for warning in result.warnings)
    return "\n".join(lines)
