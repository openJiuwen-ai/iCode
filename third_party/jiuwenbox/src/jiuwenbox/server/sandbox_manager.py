# Copyright (c) Huawei Technologies Co., Ltd. 2025. All rights reserved.
"""Sandbox lifecycle manager.

Coordinates runtime adapters, policy engine, and audit logger to manage
the full lifecycle of sandboxes: create -> start -> stop -> delete.
Persists sandbox state to disk for crash recovery.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import json
import logging
import os
import textwrap
import time
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

# Cap stdout/stderr at this many chars per audit event. Large model
# completions can dump megabytes, which is fine to keep in the runtime
# log file but explodes the audit JSONL (one line per event, designed to
# be cheap to ``tail -f``). 4 KiB is enough to keep error messages /
# tracebacks intact while keeping the audit file bounded.
_AUDIT_OUTPUT_LIMIT = 4096
_HOST_SOCKET_EXPOSED = (
    "A host Unix socket appeared where this sandbox could connect to it; "
    "the sandbox was stopped and has to be replaced"
)


def _truncate_for_audit(text: str | None, *, limit: int = _AUDIT_OUTPUT_LIMIT) -> str:
    """Return ``text`` clipped to ``limit`` chars with a visible marker.

    The tail is preferred over the head because errors typically surface
    at the end of stderr; truncation is annotated inline so the operator
    is not misled into thinking they have the full output.
    """
    if not text:
        return ""
    if len(text) <= limit:
        return text
    return text[-limit:] + f"\n[truncated, total {len(text)} chars]"


class CreateDelivery:
    """Whether the HTTP client will still accept a create it started.

    The route sets ``abandoned`` when the client drops, including before the
    runtime has registered the sandbox. ``create_sandbox`` checks it again
    before publishing READY, so a runtime that finishes after the drop does
    not leave a sandbox the client never received.

    ``registered`` is the ref this call put in the registry, set under the
    manager lock and cleared when the call rolls it back. A rollback deletes
    only that ref: a create refused for an id that already exists, or one
    cancelled before it registered, never deletes another call's sandbox.
    """

    def __init__(self) -> None:
        self.abandoned = False
        self.registered: SandboxRef | None = None


_StartEpoch = tuple[int | None, datetime | None]


def _start_epoch(ref: SandboxRef) -> _StartEpoch:
    """Which start of the sandbox ``ref`` describes; every start sets a new pid and time."""
    return ref.pid, ref.started_at


def _exec_failed_before_dispatch(result: ExecResult) -> bool:
    """True only when this exec cannot have reached the daemon.

    The runtime sets ``failed_before_dispatch`` before the control-socket
    write. A command that prints the runtime's unavailable text, including
    one that exits 0, does not set the flag and is not run again.
    """
    return result.failed_before_dispatch


def _is_daemon_ipc_file_op_failure(result: RuntimeFileOpResult) -> bool:
    if result.ok:
        return False
    return result.error in ("daemon_unavailable", "transport_failure")

from jiuwenbox.logging_config import configure_logging
from jiuwenbox.models.common import AuditEventType
from jiuwenbox.models.policy import (
    ConchDirectionPolicy,
    ConchNetworkPolicy,
    NetworkMode,
    NetworkRulePolicy,
    SecurityPolicy,
    TimeoutPolicy,
)
from jiuwenbox.models.sandbox import (
    BackgroundExecResult,
    BackgroundJobStatus,
    BackgroundJobSummary,
    ExecResult,
    KillBackgroundJobResult,
    PolicyMode,
    SandboxPhase,
    SandboxRef,
    SandboxSpec,
    generate_job_id,
    generate_sandbox_id,
    validate_custom_job_id,
    validate_custom_sandbox_id,
)
from jiuwenbox.server.audit_logger import AuditLogger
from jiuwenbox.server.policy_engine import PolicyEngine, PolicyValidationError
from jiuwenbox.server.policy_reader import PolicyReader
from jiuwenbox.server.policy_update_store import PolicyUpdateStore
from jiuwenbox.server.runtime.base import (
    RuntimeAdapter,
    RuntimeBackgroundExecRequest,
    RuntimeExecRequest,
    RuntimeFileOpResult,
)
from jiuwenbox.server.runtime.errors import (
    SandboxConflictError,
    SandboxNotFoundError,
    SandboxStateError,
)
from jiuwenbox.server.runtime.process import BackgroundJobNotFoundError, ProcessRuntime
from jiuwenbox.server.workspace import JIUWENBOX_HOME

RUNTIME_PROCESS = "process"
RUNTIME_CONCH = "conch"
RUNTIME_ENV_REMOVE_FIELDS: dict[str, tuple[str, ...]] = {
    RUNTIME_PROCESS: ("env_remove", "env_remove_prefixes"),
    RUNTIME_CONCH: (),
}
"""Exec environment-removal fields each runtime applies.

The capability endpoint reports this map, and ``exec_in_sandbox`` rejects a
request that asks for a field its runtime does not implement. Keep it in sync
with the runtime adapters: Conch passes only ``env`` to its SDK, while the
process runtime removes inherited names in the sandbox daemon before applying
overrides.
"""
# How long a delete waits for a create still starting that sandbox.
DELETE_START_WAIT_SECONDS = 30.0


def normalize_sandbox_runtime(sandbox_runtime: str | None) -> str:
    """Map API ``sandbox_runtime`` create values to stored SandboxRef values."""
    if sandbox_runtime is None:
        return RUNTIME_PROCESS
    value = sandbox_runtime.strip().lower()
    if value == "" or value == "bwrap":
        return RUNTIME_PROCESS
    if value == "conch":
        return RUNTIME_CONCH
    raise PolicyValidationError(
        f"Unsupported sandbox_runtime {sandbox_runtime!r}; "
        "expected 'bwrap' or 'conch'"
    )


configure_logging()
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SandboxExecRequest:
    command: list[str]
    workdir: str | None = None
    env: dict[str, str] | None = None
    env_remove: tuple[str, ...] | None = None
    env_remove_prefixes: tuple[str, ...] | None = None
    stdin_data: bytes | None = None
    timeout: float | None = None


@dataclass(frozen=True)
class SandboxBackgroundExecRequest:
    command: list[str]
    job_id: str | None = None
    workdir: str | None = None
    env: dict[str, str] | None = None
    stdin_data: bytes | None = None


@dataclass(frozen=True)
class SandboxListRequest:
    sandbox_path: str
    recursive: bool = False
    max_depth: int | None = None
    include_files: bool = True
    include_dirs: bool = True


class SandboxManager:
    """Manages sandbox lifecycle and state."""

    def __init__(
        self,
        runtime: RuntimeAdapter | None = None,
        policy_engine: PolicyEngine | None = None,
        audit_logger: AuditLogger | None = None,
        state_dir: Path | None = None,
        policy_reader: PolicyReader | None = None,
        policy_path: Path | None = None,
        update_policy_path: Path | None = None,
    ) -> None:
        self.runtime = runtime or ProcessRuntime()
        self._conch_runtime = None
        self._policy_updates_enabled = (
            os.getenv("JIUWENBOX_RUNTIME_PROFILE", "").lower() == "agentos"
            or update_policy_path is not None
        )
        self.update_store = PolicyUpdateStore(path=update_policy_path)
        self.policy_engine = policy_engine or PolicyEngine()
        self.audit = audit_logger or AuditLogger()
        self.state_dir = state_dir or JIUWENBOX_HOME / "sandboxes"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.policy_reader = policy_reader or PolicyReader(
            policy_engine=self.policy_engine,
            policy_path=policy_path,
        )
        base_policy = self.policy_reader.load_policy()
        self.policy = self.update_store.resolve(base_policy) if self._policy_updates_enabled else base_policy

        self._lock = asyncio.Lock()
        self._sandboxes: dict[str, SandboxRef] = {}
        self._policies: dict[str, SecurityPolicy] = {}
        # Files this manager wrote. Shutdown unlinks these paths only, so a
        # second manager using the same directories keeps its own state.
        self._owned_state_files: set[Path] = set()
        self._owned_policy_files: set[Path] = set()
        # A create's runtime start for that id, until it has finished, failed or
        # been cancelled. A delete waits for it before cleaning up, so a child
        # the start spawns after the delete began is still removed.
        self._starting: dict[str, asyncio.Task[SandboxRef]] = {}
        # At most one per id: a delete that stopped waiting for such a start
        # and finishes once it ends. A later delete of that id waits for it
        # instead of cleaning up a second time.
        self._deferred_deletes: dict[str, asyncio.Task[None]] = {}
        # At most one per registered ref: its cleanup. Every delete of that ref
        # waits for it, so a second delete cannot clean up after the id was
        # freed and taken by a new sandbox.
        self._finishing: dict[str, tuple[SandboxRef, asyncio.Task[None]]] = {}
        # 空闲沙箱淘汰: 后台 reaper task 句柄 + stop event。``None`` 表示当前没有
        # reaper 在跑 (idle_timeout 未配置 / 已被禁用 / 服务尚未 startup)。
        self._idle_reaper_task: asyncio.Task | None = None
        self._idle_reaper_stop: asyncio.Event | None = None
        # Sandbox state is treated as ephemeral: jiuwenbox starts up with an empty
        # registry, regardless of any leftover files under ``state_dir`` /
        # ``policies_dir``. The dirs themselves are recreated above so subsequent
        # ``create_sandbox`` calls can still persist YAML / JSON during a single
        # process lifetime, but nothing is read back on boot.
        #
        # On graceful shutdown ``clear_persistent_state`` removes the files this
        # manager wrote. Another manager sharing the directories keeps its own.

    def _resolve_effective_policy(
        self,
        policy_data: SecurityPolicy | Mapping[str, object] | None,
        policy_mode: PolicyMode,
    ) -> SecurityPolicy:
        base_policy = self.policy.model_copy(deep=True)
        if policy_data is None:
            return base_policy

        if isinstance(policy_data, SecurityPolicy):
            policy_payload: SecurityPolicy | Mapping[str, object] = policy_data
        else:
            policy_payload = dict(policy_data)

        if policy_mode == PolicyMode.APPEND:
            return self.policy_engine.merge_policy(base_policy, policy_payload)

        if isinstance(policy_payload, SecurityPolicy):
            return policy_payload.model_copy(deep=True)

        return SecurityPolicy.model_validate(policy_payload)

    def _load_state(self) -> None:
        """Load persisted sandbox state from ``state_dir``.

        No longer invoked from ``__init__``: jiuwenbox treats sandbox registry
        as ephemeral across restarts (see ``__init__`` for rationale). Kept as
        an opt-in helper for tooling that explicitly wants to inspect leftover
        state files.
        """
        for state_file in self.state_dir.glob("*.json"):
            try:
                data = json.loads(state_file.read_text())
                ref = SandboxRef.model_validate(data)
                self._sandboxes[ref.id] = ref
                logger.info("Loaded sandbox state: %s (%s)", ref.id, ref.phase.value)
            except Exception:
                logger.warning("Failed to load state from %s", state_file, exc_info=True)

    def clear_persistent_state(self) -> None:
        """Remove the sandbox state and policy files this manager wrote.

        Called from the FastAPI lifespan shutdown hook. Only paths recorded
        by this instance are unlinked. Two managers that share a directory
        do not delete each other's files. The directories themselves are
        preserved (recreated if missing) so other code that grabs
        ``state_dir`` / ``policies_dir`` during shutdown won't
        ``FileNotFoundError``.

        This method is best-effort: any single-file removal failure is logged
        but does not abort the rest of the cleanup. It does not stop live
        sandboxes; call :meth:`shutdown_all_sandboxes` first for that.
        """
        for label, paths in (
            ("sandbox state", self._owned_state_files),
            ("sandbox policy", self._owned_policy_files),
        ):
            removed = 0
            for entry in list(paths):
                try:
                    entry.unlink(missing_ok=True)
                    removed += 1
                except OSError as exc:
                    logger.warning(
                        "clear_persistent_state: failed to remove %s %s: %s",
                        label,
                        entry,
                        exc,
                    )
            paths.clear()
            logger.info("clear_persistent_state: removed %d %s file(s)", removed, label)

        # Match the docstring: preserve (recreate if missing) so late writers
        # during shutdown cannot FileNotFoundError on state_dir / policies_dir.
        for label, directory in (
            ("sandbox state", self.state_dir),
            ("sandbox policy", self.policy_engine.policies_dir),
        ):
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                logger.warning(
                    "clear_persistent_state: failed to recreate %s dir %s: %s",
                    label,
                    directory,
                    exc,
                )

    async def shutdown_all_sandboxes(self) -> None:
        """Best-effort teardown of every registered sandbox.

        Called from the FastAPI lifespan shutdown hook *before*
        :meth:`clear_persistent_state` so that the per-sandbox bubblewrap
        process group (and the ``sandbox-daemon.py`` running inside it) are
        actually terminated instead of being reparented to PID 1 when the
        jiuwenbox-server process exits. Each sandbox is torn down via
        :meth:`delete_sandbox`, which routes through
        ``runtime.cleanup`` -> ``runtime.stop`` -> ``os.killpg(SIGTERM/SIGKILL)``
        on the daemon's own session group.

        Individual failures are logged but do not abort the remaining
        teardowns; the goal is to avoid leaking orphan processes even if one
        sandbox's daemon refuses to cooperate.

        A runtime start still under way is cancelled first, since nothing
        will use its sandbox, so its delete need not wait out the start. The
        deletes run concurrently: one start that ignores the cancellation
        holds shutdown for one ``DELETE_START_WAIT_SECONDS`` bound, not one
        per sandbox. A delete still waiting for its start when this returns
        is logged as an error rather than dropped silently.
        """
        async with self._lock:
            sandbox_ids = list(self._sandboxes.keys())
            starts = list(self._starting.values())
        for start in starts:
            start.cancel()
        if not sandbox_ids:
            logger.info("shutdown_all_sandboxes: no live sandboxes to tear down")
            return
        logger.info(
            "shutdown_all_sandboxes: tearing down %d sandbox(es): %s",
            len(sandbox_ids),
            sandbox_ids,
        )
        results = await asyncio.gather(
            *(self.delete_sandbox(sandbox_id) for sandbox_id in sandbox_ids),
            return_exceptions=True,
        )
        for sandbox_id, result in zip(sandbox_ids, results, strict=True):
            # SandboxNotFoundError: deleted between the snapshot above and
            # now, which is a clean teardown.
            if result is None or isinstance(result, SandboxNotFoundError):
                continue
            logger.error(
                "shutdown_all_sandboxes: delete_sandbox(%s) failed",
                sandbox_id,
                exc_info=result,
            )
        for sandbox_id in self._deferred_deletes:
            logger.error(
                "shutdown_all_sandboxes: sandbox %s is still starting; its delete did not finish",
                sandbox_id,
            )

    def drop_all_host_uplinks(self) -> None:
        """Best-effort: drop isolated-mode host veths without waiting on daemons."""
        drop = getattr(self.runtime, "drop_all_host_uplinks", None)
        if callable(drop):
            drop()

    def start_idle_reaper(self) -> None:
        """Spin up the background idle-sandbox reaper task if configured.

        Reads ``self.policy.timeout``; if ``idle_timeout`` is ``None`` or
        ``<= 0`` (the default), the feature is disabled and this method is
        a no-op. Otherwise a single asyncio task runs forever in the
        background polling every ``idle_check_interval`` seconds and
        deletes any sandbox whose ``last_active_at`` is older than
        ``idle_timeout``.

        Must be called from inside the running event loop (e.g. the
        FastAPI lifespan startup hook). Safe to call multiple times --
        subsequent calls become no-ops when a reaper is already running.
        """
        timeout_cfg = self.policy.timeout
        if timeout_cfg.idle_timeout is None:
            return
        if self._idle_reaper_task is not None and not self._idle_reaper_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            logger.warning(
                "start_idle_reaper called outside a running event loop; "
                "idle sandbox reaping will not be active",
            )
            return
        self._idle_reaper_stop = asyncio.Event()
        self._idle_reaper_task = loop.create_task(
            self._idle_reaper_loop(
                idle_timeout=timeout_cfg.idle_timeout,
                check_interval=timeout_cfg.idle_check_interval,
                stop_event=self._idle_reaper_stop,
            ),
            name="jiuwenbox-idle-reaper",
        )
        logger.info(
            "idle reaper started: idle_timeout=%.1fs check_interval=%.1fs",
            timeout_cfg.idle_timeout,
            timeout_cfg.idle_check_interval,
        )

    async def update_timeout_policy(
        self,
        new_timeout: TimeoutPolicy,
    ) -> TimeoutPolicy:
        """Replace the server-level ``timeout`` policy and restart the reaper.
        """
        if new_timeout == self.policy.timeout:
            reaper_alive = (
                self._idle_reaper_task is not None
                and not self._idle_reaper_task.done()
            )
            # ``idle_timeout is None`` 时 ``start_idle_reaper`` 永远是 no-op,
            # 所以 "无 reaper" 与 "禁用" 等价, 同样可以短路掉。
            if reaper_alive or new_timeout.idle_timeout is None:
                return self.policy.timeout
        # Stop first so the old reaper -- which captured the previous
        # idle_timeout / idle_check_interval by value when it was launched --
        # does not race the new one.
        await self.stop_idle_reaper()
        self.policy = self.policy.model_copy(update={"timeout": new_timeout})
        self.start_idle_reaper()
        return self.policy.timeout

    async def stop_idle_reaper(self) -> None:
        """Signal the reaper to exit and await its termination.

        Called from the lifespan shutdown hook *before*
        :meth:`shutdown_all_sandboxes` so the reaper cannot race with
        explicit teardown (the reaper holds ``self._lock`` briefly when
        sampling, and ``delete_sandbox`` also grabs it -- letting the
        reaper run during shutdown would interleave their work and waste
        time deleting things that are about to be deleted anyway).
        """
        task = self._idle_reaper_task
        stop_event = self._idle_reaper_stop
        if task is None or stop_event is None:
            return
        stop_event.set()
        try:
            await asyncio.wait_for(task, timeout=5.0)
        except TimeoutError:
            logger.warning("idle reaper did not stop within 5s; cancelling")
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        except Exception:
            logger.exception("idle reaper raised on shutdown")
        finally:
            self._idle_reaper_task = None
            self._idle_reaper_stop = None

    async def _idle_reaper_loop(
        self,
        *,
        idle_timeout: float,
        check_interval: float,
        stop_event: asyncio.Event,
    ) -> None:
        """Per-``check_interval`` poll: delete sandboxes idle longer than
        ``idle_timeout``.

        Idleness is measured against ``last_active_at`` (in-memory only),
        falling back to ``started_at`` / ``created_at`` for sandboxes that
        somehow have no recorded activity yet. ``DELETING`` / ``STOPPED``
        sandboxes are skipped because they are either already on the way
        out or carry no live daemon to reap. Per-sandbox failures are
        swallowed (logged with stack trace) so a single broken sandbox
        cannot stall the entire reaper.
        """
        while True:
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=check_interval)
                # Stop event fired -> exit cleanly.
                return
            except TimeoutError:
                pass

            now = datetime.now(UTC)
            cutoff = now.timestamp() - idle_timeout
            async with self._lock:
                expired_ids: list[str] = []
                for sid, ref in self._sandboxes.items():
                    # Only consider READY sandboxes: PROVISIONING is still
                    # spinning up its bwrap / daemon (user code hasn't had a
                    # chance to touch it yet, so an idle judgment would be
                    # bogus); DELETING/STOPPED/ERROR have no live daemon to
                    # reap.
                    if ref.phase != SandboxPhase.READY:
                        continue
                    reference_ts = ref.last_active_at or ref.started_at or ref.created_at
                    if reference_ts.tzinfo is None:
                        # SandboxRef.created_at uses datetime.now() (naive) by
                        # default; coerce to UTC so the comparison is well-defined.
                        reference_ts = reference_ts.replace(tzinfo=UTC)
                    if reference_ts.timestamp() < cutoff:
                        expired_ids.append(sid)

            if not expired_ids:
                continue

            logger.info(
                "idle reaper: deleting %d sandbox(es) idle > %.1fs: %s",
                len(expired_ids),
                idle_timeout,
                expired_ids,
            )
            for sid in expired_ids:
                try:
                    self.audit.log(
                        AuditEventType.SANDBOX_DELETED,
                        sid,
                        reason="idle_timeout",
                        idle_timeout_seconds=idle_timeout,
                    )
                    await self.delete_sandbox(sid)
                except SandboxNotFoundError:
                    # Raced with an external delete; treat as a clean teardown.
                    continue
                except Exception:
                    logger.exception(
                        "idle reaper: delete_sandbox(%s) failed", sid,
                    )

    def register_zombie_reaper(
        self,
        loop: asyncio.AbstractEventLoop | None = None,
    ) -> bool:
        """Forward SIGCHLD reaper registration to the underlying runtime.

        Defined as a thin pass-through so the FastAPI lifespan hook can talk
        to the manager (the only object it already holds) instead of having
        to reach into ``self.runtime`` -- runtimes other than
        :class:`ProcessRuntime` may not need a reaper at all, in which case
        they can return ``True`` and the lifespan code stays uniform.
        """
        register = getattr(self.runtime, "register_zombie_reaper", None)
        if register is None:
            return True
        return register(loop)

    def unregister_zombie_reaper(
        self,
        loop: asyncio.AbstractEventLoop | None = None,
    ) -> None:
        unregister = getattr(self.runtime, "unregister_zombie_reaper", None)
        if unregister is None:
            return
        unregister(loop)

    async def _resolve_sandbox_ip_address(
        self,
        sandbox_id: str,
        runtime: RuntimeAdapter | None = None,
    ) -> str | None:
        """Best-effort IPv4 snapshot after create/start. Failures yield None."""
        adapter = runtime
        if adapter is None:
            ref = self._sandboxes.get(sandbox_id)
            if ref is None:
                return None
            adapter = self._runtime_for(ref)
        try:
            return await adapter.get_sandbox_ip_address(sandbox_id)
        except Exception:
            logger.debug(
                "Failed to resolve IP address for sandbox %s",
                sandbox_id,
                exc_info=True,
            )
            return None

    def _save_state(self, sandbox: SandboxRef) -> None:
        """Persist a single sandbox's state to disk."""
        # Defend against a missing state_dir (e.g. wiped after process start):
        # mkdir only happens in ``__init__`` otherwise, so a vanished parent
        # would turn every create into an unhandled FileNotFoundError / HTTP 500.
        self.state_dir.mkdir(parents=True, exist_ok=True)
        path = self.state_dir / f"{sandbox.id}.json"
        path.write_text(sandbox.model_dump_json(indent=2), encoding="utf-8")
        self._owned_state_files.add(path)

    def _delete_state(self, sandbox_id: str) -> None:
        path = self.state_dir / f"{sandbox_id}.json"
        path.unlink(missing_ok=True)
        # Once deleted the path is no longer this manager's: another manager
        # may reuse the id, and shutdown must not unlink its file.
        self._owned_state_files.discard(path)

    def _delete_policy(self, sandbox_id: str) -> None:
        self.policy_engine.delete_sandbox_policy(sandbox_id)
        self._owned_policy_files.discard(self.policy_engine.sandbox_policy_file(sandbox_id))

    def _get_sandbox(self, sandbox_id: str) -> SandboxRef:
        ref = self._sandboxes.get(sandbox_id)
        if ref is None:
            raise SandboxNotFoundError(f"Sandbox '{sandbox_id}' not found")
        return ref

    async def _retire_if_socket_exposed(self, ref: SandboxRef, runtime: RuntimeAdapter) -> None:
        """Stop a READY ``ref`` that can now connect to a host socket it could not reach at start.

        Caller holds ``self._lock``. Its covers cannot change while it runs,
        so it stops, taking every process in it, and is left in ERROR: the
        client then creates a replacement, covered as it starts.
        """
        exposed = await runtime.exposed_host_socket(ref.id)
        if exposed is None:
            return
        logger.warning(
            "Stopping sandbox %s: host socket %s is reachable from it", ref.id, exposed,
        )
        await runtime.stop(ref.id)
        ref.phase = SandboxPhase.ERROR
        ref.pid = None
        ref.error_message = _HOST_SOCKET_EXPOSED
        self._save_state(ref)

    @staticmethod
    def _mark_active(ref: SandboxRef) -> None:
        """Stamp ``ref.last_active_at`` with the current UTC time.

        Caller must already hold ``self._lock`` (typical pattern: call this
        right after the phase==READY check inside the same ``async with``
        block, so the timestamp is established before the IO call leaves the
        lock and races with the idle reaper).
        """
        ref.last_active_at = datetime.now(UTC)

    def _write_policy(self, sandbox_id: str, policy: SecurityPolicy) -> Path:
        """Write one sandbox policy and remember the path for this manager."""
        path = self.policy_engine.write_sandbox_policy(sandbox_id, policy)
        self._owned_policy_files.add(path)
        return path

    async def create_sandbox(
        self,
        spec: SandboxSpec,
        policy_data: SecurityPolicy | Mapping[str, object] | None = None,
        policy_mode: PolicyMode = PolicyMode.OVERRIDE,
        *,
        delivery: CreateDelivery | None = None,
    ) -> SandboxRef:
        """Create a new sandbox."""
        async with self._lock:
            if spec.sandbox_id is None:
                sandbox_id = generate_sandbox_id()
                while sandbox_id in self._sandboxes:
                    sandbox_id = generate_sandbox_id()
            else:
                validate_custom_sandbox_id(spec.sandbox_id)
                if spec.sandbox_id in self._sandboxes:
                    raise SandboxConflictError(
                        f"Sandbox '{spec.sandbox_id}' already exists"
                    )
                sandbox_id = spec.sandbox_id
            if delivery is not None and delivery.abandoned:
                raise asyncio.CancelledError
            runtime_name = normalize_sandbox_runtime(spec.sandbox_runtime)
            policy = self._resolve_effective_policy(policy_data, policy_mode)
            logger.debug("Creating sandbox %s with policy %s", sandbox_id, str(policy))
            self.policy_engine.validate_policy(policy)
            if runtime_name == RUNTIME_CONCH:
                self.policy_engine.validate_conch_policy(policy)
            # Create sandbox ref
            ref = SandboxRef(
                id=sandbox_id,
                phase=SandboxPhase.PROVISIONING,
                runtime=runtime_name,
                env=dict(spec.env),
            )
            self._sandboxes[sandbox_id] = ref
            self._policies[sandbox_id] = policy
            if delivery is not None:
                delivery.registered = ref
            try:
                self._save_state(ref)
                self.audit.log(AuditEventType.SANDBOX_CREATED, sandbox_id)
                # Write resolved policy
                policy_path = self._write_policy(sandbox_id, policy)
                self.audit.log(
                    AuditEventType.POLICY_APPLIED,
                    sandbox_id,
                    policy_name=policy.name,
                )
            except Exception:
                # Roll back in-memory registration so a failed persist cannot
                # leave a stuck PROVISIONING orphan that idle reaper skips.
                self._sandboxes.pop(sandbox_id, None)
                self._policies.pop(sandbox_id, None)
                self._delete_state(sandbox_id)
                self._delete_policy(sandbox_id)
                if delivery is not None:
                    delivery.registered = None
                raise
            runtime = self._runtime_for(ref)
            start = asyncio.create_task(self._start_created(ref, runtime, policy_path, delivery))
            self._starting[sandbox_id] = start

        # Runtime startup can be expensive. Do it outside the manager-wide lock
        # so independent sandboxes can start in parallel.
        try:
            return await start
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise
            # Only shutdown cancels the start itself.
            raise SandboxStateError(
                f"Sandbox '{sandbox_id}' did not start: the server is shutting down"
            ) from None
        finally:
            if self._starting.get(sandbox_id) is start:
                del self._starting[sandbox_id]

    async def _start_created(
        self,
        ref: SandboxRef,
        runtime: RuntimeAdapter,
        policy_path: Path,
        delivery: CreateDelivery | None,
    ) -> SandboxRef:
        """Start the runtime of a just-registered ``ref`` and publish READY, or clean it up.

        A start the client left, or a delete began on, is cleaned up here once
        it returns. A delete waits until this has returned, failed or been
        cancelled, then runs its own cleanup, so a child spawned under a
        cancelled start is not left running.
        """
        sandbox_id = ref.id
        try:
            pid = await runtime.create(
                sandbox_id=sandbox_id,
                policy_path=policy_path,
                env=ref.env,
            )
            ip_address = await self._resolve_sandbox_ip_address(
                sandbox_id, runtime=runtime,
            )
            cleanup_after_create = False
            async with self._lock:
                current_ref = self._sandboxes.get(sandbox_id)
                client_left = delivery is not None and delivery.abandoned
                if client_left or current_ref is not ref or ref.phase == SandboxPhase.DELETING:
                    cleanup_after_create = True
                else:
                    ref.phase = SandboxPhase.READY
                    ref.pid = pid
                    ref.ip_address = ip_address
                    now = datetime.now(UTC)
                    ref.started_at = now
                    # 沙箱刚创建即视为最近一次活跃, 避免在第一次 exec 到来之前就被
                    # reaper 当成 idle 误杀 (理论上不会, 但显式初始化更直白)。
                    ref.last_active_at = now
                    self._save_state(ref)
            if cleanup_after_create:
                await runtime.cleanup(sandbox_id)
        except Exception as e:
            async with self._lock:
                current_ref = self._sandboxes.get(sandbox_id)
                if current_ref is not ref or ref.phase == SandboxPhase.DELETING:
                    return ref
                ref.phase = SandboxPhase.ERROR
                ref.error_message = str(e)
                ref.ip_address = None
                logger.error("Failed to create sandbox %s: %s", sandbox_id, e)
                self._save_state(ref)

        return ref

    async def get_sandbox(self, sandbox_id: str) -> SandboxRef:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            runtime = self._runtime_for(ref)
            # Refresh running status
            if ref.phase == SandboxPhase.READY:
                if not await runtime.is_running(sandbox_id):
                    ref.phase = SandboxPhase.STOPPED
                    diagnostics = getattr(runtime, "get_exit_diagnostics", None)
                    if diagnostics is not None:
                        ref.error_message = diagnostics(sandbox_id)
                    self._save_state(ref)
                else:
                    await self._retire_if_socket_exposed(ref, runtime)
            return ref

    async def list_sandboxes(self) -> list[SandboxRef]:
        async with self._lock:
            return list(self._sandboxes.values())

    async def start_sandbox(self, sandbox_id: str) -> SandboxRef:
        async with self._lock:
            return await self._start_sandbox_unlocked(sandbox_id)

    async def _start_sandbox_unlocked(self, sandbox_id: str) -> SandboxRef:
        ref = self._get_sandbox(sandbox_id)
        runtime = self._runtime_for(ref)
        if ref.phase == SandboxPhase.READY:
            if await runtime.is_running(sandbox_id):
                return ref

        policy = self._policies.get(sandbox_id)
        if policy is None:
            policy_path = self.policy_engine.get_sandbox_policy_path(sandbox_id)
            if policy_path:
                policy = self.policy_engine.load_policy_from_file(policy_path)
            else:
                raise SandboxStateError(f"No policy found for sandbox {sandbox_id}")

        policy_path = self.policy_engine.get_sandbox_policy_path(sandbox_id)
        if policy_path is None:
            policy_path = self._write_policy(sandbox_id, policy)

        try:
            pid = await runtime.create(
                sandbox_id=sandbox_id,
                policy_path=policy_path,
                env=ref.env,
            )
            ip_address = await self._resolve_sandbox_ip_address(
                sandbox_id, runtime=runtime,
            )
            ref.phase = SandboxPhase.READY
            ref.pid = pid
            ref.ip_address = ip_address
            now = datetime.now(UTC)
            ref.started_at = now
            ref.last_active_at = now
            ref.error_message = None
        except Exception as e:
            logger.error("Failed to start sandbox %s: %s", sandbox_id, e, exc_info=True)
            ref.phase = SandboxPhase.ERROR
            ref.error_message = str(e)
            ref.ip_address = None

        self._save_state(ref)
        self.audit.log(AuditEventType.SANDBOX_STARTED, sandbox_id)
        return ref

    async def stop_sandbox(self, sandbox_id: str) -> SandboxRef:
        async with self._lock:
            return await self._stop_sandbox_unlocked(sandbox_id)

    async def _stop_sandbox_unlocked(self, sandbox_id: str) -> SandboxRef:
        ref = self._get_sandbox(sandbox_id)
        if ref.runtime == RUNTIME_CONCH:
            raise SandboxStateError(
                f"Cannot stop sandbox '{sandbox_id}': Conch runtime does not "
                "support stop; use DELETE to destroy the sandbox or "
                "POST .../restart for cold recreate"
            )
        await self._runtime_for(ref).stop(sandbox_id)
        ref.phase = SandboxPhase.STOPPED
        ref.pid = None
        self._save_state(ref)
        self.audit.log(AuditEventType.SANDBOX_STOPPED, sandbox_id)
        return ref

    async def restart_sandbox(
        self,
        sandbox_id: str,
        *,
        only_from: _StartEpoch | None = None,
    ) -> SandboxRef:
        """Stop and start the sandbox again.

        With ``only_from``, a process sandbox that is no longer on that start
        is returned as it is: another caller already restarted the daemon
        that failed, and stopping again would kill the one it started.
        """
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.runtime != RUNTIME_CONCH:
                if only_from is not None and _start_epoch(ref) != only_from:
                    return ref
                await self._stop_sandbox_unlocked(sandbox_id)
                return await self._start_sandbox_unlocked(sandbox_id)
            runtime = self._runtime_for(ref)
            policy = self._policies.get(sandbox_id)
            if policy is None:
                policy_path = self.policy_engine.get_sandbox_policy_path(sandbox_id)
                if policy_path:
                    policy = self.policy_engine.load_policy_from_file(policy_path)
                    self._policies[sandbox_id] = policy
                else:
                    raise SandboxStateError(f"No policy found for sandbox {sandbox_id}")
            policy_path = self.policy_engine.get_sandbox_policy_path(sandbox_id)
            if policy_path is None:
                policy_path = self._write_policy(sandbox_id, policy)
            env = dict(ref.env)

        # Conch has no stop: cold recreate via delete + create with retries.
        recreate = getattr(runtime, "recreate", None)
        try:
            if recreate is not None:
                pid = await recreate(
                    sandbox_id=sandbox_id,
                    policy_path=policy_path,
                    env=env,
                )
            else:
                await runtime.cleanup(sandbox_id)
                pid = await runtime.create(
                    sandbox_id=sandbox_id,
                    policy_path=policy_path,
                    env=env,
                )
            ip_address = await self._resolve_sandbox_ip_address(
                sandbox_id, runtime=runtime,
            )
            async with self._lock:
                current = self._get_sandbox(sandbox_id)
                current.phase = SandboxPhase.READY
                current.pid = pid
                current.ip_address = ip_address
                now = datetime.now(UTC)
                current.started_at = now
                current.last_active_at = now
                current.error_message = None
                self._save_state(current)
                self.audit.log(AuditEventType.SANDBOX_STARTED, sandbox_id)
                return current
        except Exception as e:
            logger.error(
                "Failed to restart Conch sandbox %s: %s",
                sandbox_id,
                e,
                exc_info=True,
            )
            async with self._lock:
                current = self._get_sandbox(sandbox_id)
                current.phase = SandboxPhase.ERROR
                current.error_message = str(e)
                current.pid = None
                current.ip_address = None
                self._save_state(current)
                return current

    async def delete_sandbox(
        self,
        sandbox_id: str,
        *,
        expected: SandboxRef | None = None,
    ) -> None:
        """Stop and remove ``sandbox_id``.

        With ``expected``, only that registered object is removed: an id
        now held by another ref raises :class:`SandboxNotFoundError`.

        A create still starting this sandbox's runtime is waited for first,
        so the cleanup also removes a child that start spawns late. The id
        stays registered, in ``DELETING``, until then, so no other create can
        take it. The wait is bounded by ``DELETE_START_WAIT_SECONDS``: when it
        runs out, or this call is cancelled, a task finishes the delete once
        the start ends and this call returns (or reraises) without it. A
        delete of an id that already has such a task waits, within the same
        bound, for that task instead.

        The cleanup runs once per ref, in its own task: concurrent deletes of
        one sandbox all wait for the same cleanup, and a cancelled caller
        stops waiting while the cleanup goes on.
        """
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if expected is not None and ref is not expected:
                raise SandboxNotFoundError(f"Sandbox '{sandbox_id}' not found")
            runtime = self._runtime_for(ref)
            ref.phase = SandboxPhase.DELETING
            self._save_state(ref)
            start = self._starting.get(sandbox_id)
            deferred = self._deferred_deletes.get(sandbox_id)

        if deferred is not None:
            await asyncio.wait({deferred}, timeout=DELETE_START_WAIT_SECONDS)
            return
        if start is not None and not start.done():
            try:
                await asyncio.wait({start}, timeout=DELETE_START_WAIT_SECONDS)
            except asyncio.CancelledError:
                self._defer_delete(start, ref, runtime)
                raise
            if not start.done():
                self._defer_delete(start, ref, runtime)
                logger.warning(
                    "Sandbox %s is still starting after %.0fs; it is deleted once the start ends",
                    sandbox_id,
                    DELETE_START_WAIT_SECONDS,
                )
                return
        await self._finish_delete_once(ref, runtime)

    async def _finish_delete_once(self, ref: SandboxRef, runtime: RuntimeAdapter) -> None:
        sandbox_id = ref.id
        entry = self._finishing.get(sandbox_id)
        if entry is not None and entry[0] is ref:
            finish = entry[1]
        else:
            finish = asyncio.get_running_loop().create_task(self._finish_delete(ref, runtime))
            self._finishing[sandbox_id] = (ref, finish)

            def _forget(done: asyncio.Task[None]) -> None:
                current = self._finishing.get(sandbox_id)
                if current is not None and current[1] is done:
                    del self._finishing[sandbox_id]
                if not done.cancelled() and done.exception() is not None:
                    logger.warning(
                        "Cleanup of sandbox %s failed",
                        sandbox_id,
                        exc_info=done.exception(),
                    )

            finish.add_done_callback(_forget)
        await asyncio.wait({finish})
        finish.result()

    def _defer_delete(
        self,
        start: asyncio.Task[SandboxRef],
        ref: SandboxRef,
        runtime: RuntimeAdapter,
    ) -> None:
        sandbox_id = ref.id
        if sandbox_id in self._deferred_deletes:
            return
        task = asyncio.get_running_loop().create_task(self._delete_after_start(start, ref, runtime))
        self._deferred_deletes[sandbox_id] = task

        def _forget(done: asyncio.Task[None]) -> None:
            if self._deferred_deletes.get(sandbox_id) is done:
                del self._deferred_deletes[sandbox_id]

        task.add_done_callback(_forget)

    async def _delete_after_start(
        self,
        start: asyncio.Task[SandboxRef],
        ref: SandboxRef,
        runtime: RuntimeAdapter,
    ) -> None:
        await asyncio.wait({start})
        # The cleanup task logs its own failure.
        with contextlib.suppress(Exception):
            await self._finish_delete_once(ref, runtime)

    async def _finish_delete(self, ref: SandboxRef, runtime: RuntimeAdapter) -> None:
        sandbox_id = ref.id
        # Cleanup can wait on processes and namespace teardown. Keep it outside
        # the global state lock so deleting one sandbox does not block unrelated
        # sandbox operations.
        await runtime.cleanup(sandbox_id)
        self._delete_policy(sandbox_id)
        self.audit.log(AuditEventType.SANDBOX_DELETED, sandbox_id)

        async with self._lock:
            if self._sandboxes.get(sandbox_id) is ref:
                self._sandboxes.pop(sandbox_id, None)
                self._policies.pop(sandbox_id, None)
                self._delete_state(sandbox_id)

    async def exec_in_sandbox(
        self,
        sandbox_id: str,
        request: SandboxExecRequest,
    ) -> ExecResult:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            runtime = self._runtime_for(ref)
            runtime_name = ref.runtime
            supported_removals = RUNTIME_ENV_REMOVE_FIELDS.get(runtime_name, ())
            missing_removals = [
                name
                for name, requested in (
                    ("env_remove", bool(request.env_remove)),
                    ("env_remove_prefixes", bool(request.env_remove_prefixes)),
                )
                if requested and name not in supported_removals
            ]
            if missing_removals:
                raise SandboxStateError(
                    f"Sandbox runtime {runtime_name!r} does not support exec environment removal "
                    f"({', '.join(missing_removals)})."
                )
            if ref.phase == SandboxPhase.READY:
                await self._retire_if_socket_exposed(ref, runtime)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot exec in sandbox '{sandbox_id}': state is {ref.phase.value}"
                )
            self._mark_active(ref)
            epoch = _start_epoch(ref)

        # One audit row per exec, emitted **after** the runtime returns so
        # the payload covers both intent (command/workdir) and outcome
        # (exit_code, stdout/stderr tail, duration, error). The earlier
        # pre-call ``EXEC_COMMAND`` was dropped: it doubled the JSONL
        # volume without adding any information not already present here.
        start = time.monotonic()
        runtime_request = RuntimeExecRequest(
            command=request.command,
            workdir=request.workdir,
            env=request.env,
            env_remove=request.env_remove,
            env_remove_prefixes=request.env_remove_prefixes,
            stdin_data=request.stdin_data,
            timeout=request.timeout,
        )
        try:
            result = await runtime.exec(sandbox_id, runtime_request)
            # Restart only when the command was not dispatched. An IPC
            # timeout means the request was already written; exec again
            # would run that command a second time.
            if runtime_name == RUNTIME_PROCESS and _exec_failed_before_dispatch(result):
                logger.warning(
                    "Daemon IPC channel unavailable for sandbox %s before "
                    "dispatch (exit=%s), restarting sandbox once",
                    sandbox_id,
                    result.exit_code,
                )
                restarted = await self.restart_sandbox(sandbox_id, only_from=epoch)
                if restarted.phase != SandboxPhase.READY:
                    detail = restarted.error_message or "no detail"
                    raise SandboxStateError(
                        f"Cannot exec in sandbox '{sandbox_id}': restart left it "
                        f"{restarted.phase.value}: {detail}"
                    )
                result = await runtime.exec(sandbox_id, runtime_request)
        except asyncio.CancelledError:
            # The HTTP client dropped, or this exec task was cancelled.
            # Propagate so ProcessRuntime closes this call's daemon socket.
            # Do not restart and do not audit the cancel as a failed command.
            raise
        except Exception as exc:
            self.audit.log(
                AuditEventType.EXEC_COMMAND,
                sandbox_id,
                command=request.command,
                workdir=request.workdir,
                ok=False,
                error=repr(exc),
                duration_ms=int((time.monotonic() - start) * 1000),
            )
            raise
        self.audit.log(
            AuditEventType.EXEC_COMMAND,
            sandbox_id,
            command=request.command,
            workdir=request.workdir,
            ok=result.exit_code == 0,
            exit_code=result.exit_code,
            stdout=_truncate_for_audit(result.stdout),
            stderr=_truncate_for_audit(result.stderr),
            duration_ms=int((time.monotonic() - start) * 1000),
        )
        return result

    async def exec_background_in_sandbox(
        self,
        sandbox_id: str,
        request: SandboxBackgroundExecRequest,
    ) -> BackgroundExecResult:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            runtime = self._runtime_for(ref)
            if ref.phase == SandboxPhase.READY:
                await self._retire_if_socket_exposed(ref, runtime)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot exec in sandbox '{sandbox_id}': state is {ref.phase.value}"
                )
            self._mark_active(ref)

        job_id = (
            generate_job_id()
            if request.job_id is None or request.job_id.strip() == ""
            else validate_custom_job_id(request.job_id.strip())
        )
        existing = await runtime.list_background_jobs(sandbox_id)
        if any(item.job_id == job_id for item in existing):
            raise SandboxConflictError(
                f"Background job '{job_id}' already exists in sandbox '{sandbox_id}'",
            )

        start = time.monotonic()
        try:
            result = await runtime.exec_background(
                sandbox_id,
                RuntimeBackgroundExecRequest(
                    command=request.command,
                    job_id=job_id,
                    workdir=request.workdir,
                    env=request.env,
                    stdin_data=request.stdin_data,
                ),
            )
        except Exception as exc:
            self.audit.log(
                AuditEventType.EXEC_COMMAND,
                sandbox_id,
                command=request.command,
                workdir=request.workdir,
                background=True,
                ok=False,
                error=repr(exc),
                duration_ms=int((time.monotonic() - start) * 1000),
            )
            raise
        self.audit.log(
            AuditEventType.EXEC_COMMAND,
            sandbox_id,
            command=request.command,
            workdir=request.workdir,
            background=True,
            ok=result.started,
            started=result.started,
            job_id=result.job_id,
            pid=result.pid,
            running=result.running,
            exit_code=result.exit_code,
            error=result.error_message,
            duration_ms=int((time.monotonic() - start) * 1000),
        )
        return result

    async def get_background_job_in_sandbox(
        self,
        sandbox_id: str,
        job_id: str,
    ) -> BackgroundJobStatus:
        async with self._lock:
            runtime = self._runtime_for(self._get_sandbox(sandbox_id))
        return await runtime.get_background_job(sandbox_id, job_id)

    async def list_background_jobs_in_sandbox(
        self,
        sandbox_id: str,
        *,
        running_only: bool = False,
    ) -> list[BackgroundJobSummary]:
        async with self._lock:
            runtime = self._runtime_for(self._get_sandbox(sandbox_id))
        return await runtime.list_background_jobs(
            sandbox_id,
            running_only=running_only,
        )

    async def kill_background_job_in_sandbox(
        self,
        sandbox_id: str,
        job_id: str,
        signal: int = 15,
    ) -> KillBackgroundJobResult:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot kill background job in sandbox '{sandbox_id}': "
                    f"state is {ref.phase.value}"
                )
            self._mark_active(ref)
            runtime = self._runtime_for(ref)

        start = time.monotonic()
        try:
            result = await runtime.kill_background_job(
                sandbox_id,
                job_id,
                signum=signal,
            )
        except BackgroundJobNotFoundError:
            raise
        except Exception as exc:
            self.audit.log(
                AuditEventType.KILL_BACKGROUND_JOB,
                sandbox_id,
                job_id=job_id,
                signal=signal,
                killed=False,
                reason=repr(exc),
                duration_ms=int((time.monotonic() - start) * 1000),
            )
            raise
        self.audit.log(
            AuditEventType.KILL_BACKGROUND_JOB,
            sandbox_id,
            job_id=job_id,
            signal=signal,
            killed=result.killed,
            reason=result.reason,
            exit_code=result.exit_code,
            duration_ms=int((time.monotonic() - start) * 1000),
        )
        return result

    async def upload_file_to_sandbox(
        self,
        sandbox_id: str,
        sandbox_path: str,
        content: bytes,
    ) -> None:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot upload to sandbox '{sandbox_id}': state is {ref.phase.value}"
                )
            self._mark_active(ref)
            runtime = self._runtime_for(ref)

        # One audit row per upload, emitted after the call returns so the
        # payload covers both intent (path/size) and outcome (ok, error,
        # which transport landed it). The earlier pre-call event was
        # dropped (see ``exec_in_sandbox`` for the same rationale).
        start = time.monotonic()

        def _emit_result(ok: bool, **extra) -> None:
            self.audit.log(
                AuditEventType.FILE_TRANSFER,
                sandbox_id,
                direction="upload",
                sandbox_path=sandbox_path,
                size=len(content),
                ok=ok,
                duration_ms=int((time.monotonic() - start) * 1000),
                **extra,
            )

        # Fast path: tell the in-sandbox daemon to write the file in its
        # own process. The daemon already runs with the sandbox uid/gid,
        # mount layout, seccomp filter, and Landlock ruleset, so doing
        # the write in-process is exactly equivalent (security-wise) to
        # spawning ``bash -c 'cat > "$target"'`` but skips the bash
        # cold-start and an extra fork/exec roundtrip per upload.
        try:
            result = await runtime.write_file(
                sandbox_id,
                sandbox_path,
                content,
                mkdir_parents=True,
            )
        except Exception as exc:
            _emit_result(False, error=repr(exc), path="ipc")
            raise
        if result.ok:
            _emit_result(True, path="ipc")
            return

        if result.error in ("daemon_unavailable", "transport_failure", "unsupported"):
            # Fallback path runs ``exec_in_sandbox`` internally which
            # itself emits one ``EXEC_COMMAND`` row for the bash+cat
            # invocation; we still emit ``FILE_TRANSFER`` here so the
            # per-transfer summary is one greppable line regardless of
            # whether IPC or the fallback ran.
            try:
                await self._upload_via_exec_fallback(sandbox_id, sandbox_path, content)
            except Exception as exc:
                _emit_result(False, error=repr(exc), path="exec_fallback")
                raise
            _emit_result(True, path="exec_fallback")
            return

        detail = result.detail or result.error or "unknown failure"
        _emit_result(False, error=detail, path="ipc")
        raise SandboxStateError(
            f"Failed to upload file to '{sandbox_path}': {detail}"
        )

    async def _upload_via_exec_fallback(
        self,
        sandbox_id: str,
        sandbox_path: str,
        content: bytes,
    ) -> None:
        """Legacy ``bash + cat`` upload path used only when the IPC fast
        path is unavailable (e.g. an older runtime adapter, or a sandbox
        whose daemon flagged itself unhealthy mid-request)."""
        upload_script = textwrap.dedent(
            """
            set -euo pipefail
            target="$1"
            parent=$(dirname -- "$target") || {
                status=$?
                printf "dirname failed for upload target '%s' (exit %s)\\n" "$target" "$status" >&2
                exit "$status"
            }
            mkdir -p -- "$parent" || {
                status=$?
                uid=$(id -u 2>/dev/null || true)
                gid=$(id -g 2>/dev/null || true)
                parent_parent=$(dirname -- "$parent" 2>/dev/null || true)
                printf "mkdir failed: parent='%s' target='%s'\\n" "$parent" "$target" >&2
                printf "sandbox identity: uid=%s gid=%s exit=%s\\n" "$uid" "$gid" "$status" >&2
                if [ -n "$parent_parent" ]; then
                    ls -ld -- "$parent_parent" "$parent" >&2 || true
                fi
                exit "$status"
            }
            cat > "$target" || {
                status=$?
                printf "write failed: target='%s' exit=%s\\n" "$target" "$status" >&2
                exit "$status"
            }
            """
        ).strip()
        result = await self.exec_in_sandbox(
            sandbox_id,
            SandboxExecRequest(
                command=[
                    "bash",
                    "-c",
                    upload_script,
                    "jiuwenbox-upload",
                    sandbox_path,
                ],
                stdin_data=content,
            ),
        )
        if result.exit_code != 0:
            detail = (result.stderr or result.stdout).strip()
            if not detail:
                detail = f"command exited with code {result.exit_code} without stderr/stdout"
            raise SandboxStateError(
                f"Failed to upload file to '{sandbox_path}': {detail}"
            )

    async def download_file_from_sandbox(
        self,
        sandbox_id: str,
        sandbox_path: str,
    ) -> bytes:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot download from sandbox '{sandbox_id}': state is {ref.phase.value}"
                )
            self._mark_active(ref)
            runtime = self._runtime_for(ref)
            runtime_name = ref.runtime

        # Mirror of ``upload_file_to_sandbox``: a single post-result row
        # carrying intent + outcome. ``size`` is filled in on success
        # (from the actual bytes returned), 0 otherwise.
        start = time.monotonic()

        def _emit_result(ok: bool, size: int = 0, **extra) -> None:
            self.audit.log(
                AuditEventType.FILE_TRANSFER,
                sandbox_id,
                direction="download",
                sandbox_path=sandbox_path,
                size=size,
                ok=ok,
                duration_ms=int((time.monotonic() - start) * 1000),
                **extra,
            )

        # Fast path: ask the daemon to read the file directly. The daemon
        # carries the sandbox's full security envelope so it cannot read
        # any path that user code couldn't read. Binary content survives
        # the IPC unchanged - no base64 round-trip.
        try:
            result = await runtime.read_file(sandbox_id, sandbox_path)
        except Exception as exc:
            _emit_result(False, error=repr(exc), path="ipc")
            raise
        if (
            runtime_name == RUNTIME_PROCESS
            and not result.ok
            and _is_daemon_ipc_file_op_failure(result)
        ):
            logger.warning(
                "Daemon IPC read failed for sandbox %s (%s), restarting sandbox once",
                sandbox_id,
                result.error,
            )
            await self.restart_sandbox(sandbox_id)
            result = await runtime.read_file(sandbox_id, sandbox_path)
        if result.ok:
            content = result.content or b""
            _emit_result(True, size=len(content), path="ipc")
            return content

        if result.error == "not_found":
            _emit_result(False, error="not_found", path="ipc")
            raise FileNotFoundError(sandbox_path)
        if result.error in ("is_directory", "is_a_directory"):
            _emit_result(False, error=result.error, path="ipc")
            raise SandboxStateError(f"Sandbox path '{sandbox_path}' is a directory")
        if result.error == "is_symlink":
            _emit_result(False, error="is_symlink", path="ipc")
            raise SandboxStateError(
                f"Refusing to follow symlink at '{sandbox_path}'"
            )
        if result.error in ("daemon_unavailable", "transport_failure", "unsupported"):
            # Fallback path emits its own ``EXEC_COMMAND`` row for the
            # bash+base64 invocation; we still emit ``FILE_TRANSFER`` so
            # the per-transfer summary is one greppable line regardless
            # of which transport landed it.
            try:
                content = await self._download_via_exec_fallback(sandbox_id, sandbox_path)
            except Exception as exc:
                _emit_result(False, error=repr(exc), path="exec_fallback")
                raise
            _emit_result(True, size=len(content), path="exec_fallback")
            return content

        detail = result.detail or result.error or "unknown failure"
        _emit_result(False, error=detail, path="ipc")
        raise SandboxStateError(
            f"Failed to download file from '{sandbox_path}': {detail}"
        )

    async def _download_via_exec_fallback(
        self,
        sandbox_id: str,
        sandbox_path: str,
    ) -> bytes:
        """Legacy bash+base64 download path used only when the IPC fast
        path is unavailable."""
        result = await self.exec_in_sandbox(
            sandbox_id,
            SandboxExecRequest(
                command=[
                    "bash",
                    "-c",
                    (
                        "set -euo pipefail; "
                        'target="$1"; '
                        'if [ ! -e "$target" ]; then exit 44; fi; '
                        'if [ -d "$target" ]; then exit 45; fi; '
                        'base64 -w 0 -- "$target"'
                    ),
                    "jiuwenbox-download",
                    sandbox_path,
                ],
            ),
        )
        if result.exit_code == 44:
            raise FileNotFoundError(sandbox_path)
        if result.exit_code == 45:
            raise SandboxStateError(f"Sandbox path '{sandbox_path}' is a directory")
        if result.exit_code != 0:
            raise SandboxStateError(
                f"Failed to download file from '{sandbox_path}': {result.stderr or result.stdout}"
            )

        try:
            return base64.b64decode(result.stdout.encode(), validate=True)
        except binascii.Error as exc:
            raise SandboxStateError(
                f"Failed to decode downloaded file from '{sandbox_path}'"
            ) from exc

    async def list_files_in_sandbox(
        self,
        sandbox_id: str,
        request: SandboxListRequest,
    ) -> list[dict[str, object]]:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot list files in sandbox '{sandbox_id}': state is {ref.phase.value}"
                )
            self._mark_active(ref)
            runtime = self._runtime_for(ref)

        # Fast path: ask the daemon to walk the directory in-process.
        # Saves the python3 cold start and the fork+exec that the legacy
        # helper paid on every call.
        result = await runtime.list_dir(
            sandbox_id,
            request.sandbox_path,
            recursive=request.recursive,
            max_depth=request.max_depth,
            include_files=request.include_files,
            include_dirs=request.include_dirs,
        )
        if result.ok:
            return list(result.items or [])

        if result.error == "not_found":
            raise FileNotFoundError(request.sandbox_path)
        if result.error in ("not_a_directory", "is_not_a_directory"):
            raise SandboxStateError(
                f"Sandbox path '{request.sandbox_path}' is not a directory"
            )
        if result.error in ("daemon_unavailable", "transport_failure", "unsupported"):
            return await self._list_via_exec_fallback(sandbox_id, request)

        detail = result.detail or result.error or "unknown failure"
        raise SandboxStateError(
            f"Failed to list files in '{request.sandbox_path}': {detail}"
        )

    async def _list_via_exec_fallback(
        self,
        sandbox_id: str,
        request: SandboxListRequest,
    ) -> list[dict[str, object]]:
        """Legacy ``python3`` helper kept for runtimes without a daemon
        IPC channel."""
        script = textwrap.dedent(
            """
            import datetime
            import json
            import os
            from pathlib import Path
            import sys

            root = Path(sys.argv[1])
            recursive = sys.argv[2] == "1"
            max_depth = None if sys.argv[3] == "" else int(sys.argv[3])
            include_files = sys.argv[4] == "1"
            include_dirs = sys.argv[5] == "1"

            if not root.exists():
                sys.exit(44)
            if not root.is_dir():
                sys.exit(45)

            if recursive:
                entries = root.rglob("*")
            else:
                entries = root.iterdir()

            items = []
            for entry in entries:
                try:
                    stat = entry.stat()
                except OSError:
                    continue

                rel_parts = entry.relative_to(root).parts
                if max_depth is not None and len(rel_parts) > max_depth:
                    continue

                is_dir = entry.is_dir()
                if is_dir and not include_dirs:
                    continue
                if not is_dir and not include_files:
                    continue

                items.append({
                    "name": entry.name,
                    "path": str(entry),
                    "size": 0 if is_dir else stat.st_size,
                    "is_directory": is_dir,
                    "modified_time": datetime.datetime.fromtimestamp(stat.st_mtime).isoformat(),
                    "type": None if is_dir else os.path.splitext(entry.name)[1] or None,
                })

            items.sort(key=lambda item: item["path"])
            print(json.dumps(items, ensure_ascii=False))
            """
        ).strip()

        result = await self.exec_in_sandbox(
            sandbox_id,
            SandboxExecRequest(
                command=[
                    "python3",
                    "-S",
                    "-c",
                    script,
                    request.sandbox_path,
                    "1" if request.recursive else "0",
                    "" if request.max_depth is None else str(request.max_depth),
                    "1" if request.include_files else "0",
                    "1" if request.include_dirs else "0",
                ],
            ),
        )
        if result.exit_code == 44:
            raise FileNotFoundError(request.sandbox_path)
        if result.exit_code == 45:
            raise SandboxStateError(
                f"Sandbox path '{request.sandbox_path}' is not a directory"
            )
        if result.exit_code != 0:
            raise SandboxStateError(
                f"Failed to list files in '{request.sandbox_path}': {result.stderr or result.stdout}"
            )
        return json.loads(result.stdout or "[]")

    async def search_files_in_sandbox(
        self,
        sandbox_id: str,
        sandbox_path: str,
        pattern: str,
        exclude_patterns: list[str] | None = None,
    ) -> list[dict[str, object]]:
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.phase != SandboxPhase.READY:
                raise SandboxStateError(
                    f"Cannot search files in sandbox '{sandbox_id}': state is {ref.phase.value}"
                )
            self._mark_active(ref)
            runtime = self._runtime_for(ref)

        result = await runtime.search_files(
            sandbox_id,
            sandbox_path,
            [pattern],
            exclude_patterns=exclude_patterns,
        )
        if result.ok:
            return list(result.items or [])
        if result.error != "unsupported":
            if result.error == "not_found":
                raise FileNotFoundError(sandbox_path)
            raise SandboxStateError(
                f"Failed to search files in '{sandbox_path}': "
                f"{result.detail or result.error}"
            )

        script = textwrap.dedent(
            """
            import datetime
            import fnmatch
            import json
            import os
            from pathlib import Path
            import sys

            root = Path(sys.argv[1])
            pattern = sys.argv[2]
            exclude_patterns = json.loads(sys.argv[3])

            if not root.exists():
                sys.exit(44)
            if not root.is_dir():
                sys.exit(45)

            items = []
            for entry in root.rglob("*"):
                if not entry.is_file():
                    continue
                rel = str(entry.relative_to(root))
                if not (fnmatch.fnmatch(entry.name, pattern) or fnmatch.fnmatch(rel, pattern)):
                    continue
                if any(fnmatch.fnmatch(entry.name, item) or fnmatch.fnmatch(rel, item) for item in exclude_patterns):
                    continue

                try:
                    stat = entry.stat()
                except OSError:
                    continue

                items.append({
                    "name": entry.name,
                    "path": str(entry),
                    "size": stat.st_size,
                    "is_directory": False,
                    "modified_time": datetime.datetime.fromtimestamp(stat.st_mtime).isoformat(),
                    "type": os.path.splitext(entry.name)[1] or None,
                })

            items.sort(key=lambda item: item["path"])
            print(json.dumps(items, ensure_ascii=False))
            """
        ).strip()

        result = await self.exec_in_sandbox(
            sandbox_id,
            SandboxExecRequest(
                # ``-S`` skips ``import site`` for the in-sandbox python3 cold
                # start; the helper script only needs the standard library.
                command=[
                    "python3",
                    "-S",
                    "-c",
                    script,
                    sandbox_path,
                    pattern,
                    json.dumps(exclude_patterns or []),
                ],
            ),
        )
        if result.exit_code == 44:
            raise FileNotFoundError(sandbox_path)
        if result.exit_code == 45:
            raise SandboxStateError(f"Sandbox path '{sandbox_path}' is not a directory")
        if result.exit_code != 0:
            raise SandboxStateError(
                f"Failed to search files in '{sandbox_path}': {result.stderr or result.stdout}"
            )
        return json.loads(result.stdout or "[]")

    async def get_logs(self, sandbox_id: str) -> str:
        async with self._lock:
            self._get_sandbox(sandbox_id)
            return self.audit.read_logs_raw(sandbox_id)

    async def get_policy(self, sandbox_id: str) -> SecurityPolicy | None:
        async with self._lock:
            policy = self._policies.get(sandbox_id)
            if policy is not None:
                return policy

            if self._sandboxes.get(sandbox_id) is None:
                return None

            policy_path = self.policy_engine.get_sandbox_policy_path(sandbox_id)
            if policy_path is None:
                return None

            policy = self.policy_engine.load_policy_from_file(policy_path)
            self._policies[sandbox_id] = policy
            return policy

    _POLICY_UPDATE_TOP_KEYS = frozenset({"network", "conch"})
    _CONCH_UPDATE_KEYS = frozenset({"network"})
    _NETWORK_UPDATE_KEYS = frozenset({"egress", "ingress"})

    @classmethod
    def validate_network_policy_update(
        cls,
        policy_data: Mapping[str, object] | None,
    ) -> tuple[dict[str, object] | None, dict[str, object] | None]:
        """Validate a process-runtime network update payload.

        Kept for compatibility with callers that only touch ``policy.network``.
        """
        process = cls.validate_policy_update_payload(
            policy_data,
            allow_network=True,
            allow_conch=False,
            require_any=True,
        )
        return process["network"]

    def _merge_network_rules_update(
        self,
        current: SecurityPolicy,
        egress: dict[str, object] | None,
        ingress: dict[str, object] | None,
        policy_mode: PolicyMode,
    ) -> SecurityPolicy:
        """Apply egress/ingress update onto a sandbox's current effective policy."""
        if not self._policy_updates_enabled and policy_mode == PolicyMode.OVERRIDE:
            # Personal ProcessRuntime retains develop's full directional
            # replacement. AgentOS updates instead preserve absent leaves.
            network = current.network.model_copy(deep=True)
            if egress is not None:
                network.egress = NetworkRulePolicy.model_validate(egress)
            if ingress is not None:
                network.ingress = NetworkRulePolicy.model_validate(ingress)
            return current.model_copy(deep=True, update={"network": network})
        network_fragment: dict[str, object] = {}
        if egress is not None:
            network_fragment["egress"] = egress
        if ingress is not None:
            network_fragment["ingress"] = ingress
        fragment: dict[str, object] = {"network": network_fragment}
        return self.policy_engine.merge_policy(
            current, fragment, mode=policy_mode.value,
        )

    async def _load_sandbox_policy_unlocked(self, sandbox_id: str) -> SecurityPolicy:
        policy = self._policies.get(sandbox_id)
        if policy is not None:
            return policy
        policy_path = self.policy_engine.get_sandbox_policy_path(sandbox_id)
        if policy_path is None:
            raise SandboxStateError(f"No policy found for sandbox {sandbox_id}")
        policy = self.policy_engine.load_policy_from_file(policy_path)
        self._policies[sandbox_id] = policy
        return policy

    async def _apply_network_policy_update_unlocked(
        self,
        sandbox_id: str,
        egress: dict[str, object] | None,
        ingress: dict[str, object] | None,
        policy_mode: PolicyMode,
        *,
        reject_host: bool,
    ) -> SecurityPolicy | None:
        """Merge, persist, and optionally hot-apply process network rules."""
        ref = self._get_sandbox(sandbox_id)
        if ref.runtime != RUNTIME_PROCESS:
            if reject_host:
                raise PolicyValidationError(
                    f"Sandbox '{sandbox_id}' uses runtime '{ref.runtime}'; "
                    "update policy.conch.network instead of policy.network"
                )
            return None

        current = await self._load_sandbox_policy_unlocked(sandbox_id)
        if current.network.mode != NetworkMode.ISOLATED:
            if reject_host:
                raise PolicyValidationError(
                    f"Cannot update network rules for sandbox '{sandbox_id}': "
                    f"network.mode is '{current.network.mode.value}' "
                    "(only isolated sandboxes support dynamic network updates)"
                )
            return None

        updated = self._merge_network_rules_update(
            current, egress, ingress, policy_mode,
        )
        self.policy_engine.validate_policy(updated)
        self._persist_updated_policy(sandbox_id, updated)

        runtime = self._runtime_for(ref)
        hot_apply = (
            ref.phase == SandboxPhase.READY
            and await runtime.is_running(sandbox_id)
        )
        if hot_apply:
            update_fn = getattr(runtime, "update_network_policy", None)
            if update_fn is None:
                raise SandboxStateError(
                    f"Runtime cannot hot-update network policy for sandbox '{sandbox_id}'"
                )
            await update_fn(sandbox_id, updated.network)

        return updated

    async def update_policy(
        self,
        sandbox_id: str,
        policy_data: Mapping[str, object] | None,
        policy_mode: PolicyMode = PolicyMode.OVERRIDE,
    ) -> SecurityPolicy:
        """Update network ingress/egress for a single sandbox."""
        if self._get_sandbox(sandbox_id).runtime != RUNTIME_CONCH:
            return await self._update_process_policy(sandbox_id, policy_data=policy_data, policy_mode=policy_mode)
        async with self._lock:
            ref = self._get_sandbox(sandbox_id)
            if ref.runtime == RUNTIME_CONCH:
                fragments = self.validate_policy_update_payload(
                    policy_data,
                    allow_network=False,
                    allow_conch=True,
                    require_any=True,
                )
                conch = fragments["conch"]
                if conch is None:
                    raise PolicyValidationError(
                        "policy.conch.network is required for Conch network update"
                    )
                egress, ingress = conch
                updated = await self._apply_conch_network_policy_update_unlocked(
                    sandbox_id,
                    egress,
                    ingress,
                    policy_mode,
                    reject_mismatch=True,
                )
            else:
                fragments = self.validate_policy_update_payload(
                    policy_data,
                    allow_network=True,
                    allow_conch=False,
                    require_any=True,
                )
                network = fragments["network"]
                if network is None:
                    raise PolicyValidationError(
                        "policy.network is required for process network update"
                    )
                egress, ingress = network
                updated = await self._apply_network_policy_update_unlocked(
                    sandbox_id,
                    egress,
                    ingress,
                    policy_mode,
                    reject_host=True,
                )
            if updated is None:
                raise SandboxStateError(
                    f"Failed to update network policy for sandbox '{sandbox_id}'"
                )
            return updated

    async def update_all_policies(
        self,
        policy_data: Mapping[str, object] | None,
        policy_mode: PolicyMode = PolicyMode.OVERRIDE,
        update_default_policy: bool = False,
        update_existing_sandboxes: bool = True,
    ) -> dict[str, object]:
        """Apply a policy fragment to the default template and/or live sandboxes.

        When ``update_default_policy`` is true the (full sandbox) fragment is
        deep-merged into ``self.policy`` and the result is written to
        ``update_policy.yaml`` (single merged document, overwritten each time).
        On restart that file becomes the default policy when present.
        ``timeout`` changes also restart the idle reaper.
        ``inference_privacy_proxies`` is ignored.

        When ``update_existing_sandboxes`` is true only ``network`` /
        ``conch.network`` egress/ingress are hot-applied to registered sandboxes.
        """
        # Fast path: no default-policy persistence and no conch sandbox to
        # fan out to, so only live network policies need a hot update.
        fast_path = (
            not self._policy_updates_enabled
            and not update_default_policy
            and update_existing_sandboxes
        )
        if fast_path and all(
            ref.runtime != RUNTIME_CONCH for ref in self._sandboxes.values()
        ):
            result = await self._update_all_network_policies(policy_data=policy_data, policy_mode=policy_mode)
            return {**result, "default_updated": False, "default_policy": None}
        if update_default_policy and not self._policy_updates_enabled:
            raise PolicyValidationError("default policy persistence requires AgentOS profile")
        fragment = self._strip_batch_policy_fragment(policy_data)
        process_fragment = None
        conch_fragment = None
        if update_existing_sandboxes:
            hot_fragments = self._extract_hot_update_network_fragments(fragment)
            process_fragment = hot_fragments["network"]
            conch_fragment = hot_fragments["conch"]

        default_policy: dict[str, object] | None = None
        sandbox_ids: list[str] = []
        async with self._lock:
            if update_default_policy:
                # Merge against the latest committed default under the lock;
                # concurrent API and watch updates must not lose each other.
                candidate = self.policy_engine.merge_policy(
                    self.policy, fragment, mode=policy_mode.value,
                )
                self.policy_engine.validate_policy(candidate)
                self.policy_engine.validate_conch_policy(candidate)
                previous_timeout = self.policy.timeout
                self.update_store.save(candidate)
                self.policy = candidate
                default_policy = self.policy.model_dump(mode="json")
                logger.info(
                    "default sandbox policy updated (mode=%s); "
                    "persisted to %s",
                    policy_mode.value,
                    self.update_store.path,
                )
                if self.policy.timeout != previous_timeout:
                    # update_timeout_policy grabs no outer lock itself; we already
                    # hold ``self._lock``. Re-apply timeout via stop/start reaper
                    # without re-entering the lock-dependent paths that mutate
                    # ``self.policy`` twice: set timeout is already on self.policy.
                    await self.stop_idle_reaper()
                    self.start_idle_reaper()
            if update_existing_sandboxes:
                sandbox_ids = list(self._sandboxes.keys())

        updated_ids: list[str] = []
        skipped: list[dict[str, str]] = []
        failed: list[dict[str, str]] = []

        if not update_existing_sandboxes:
            return {
                "updated": updated_ids,
                "skipped": skipped,
                "failed": failed,
                "default_updated": update_default_policy,
                "default_policy": default_policy,
            }

        for sandbox_id in sandbox_ids:
            try:
                async with self._lock:
                    ref = self._get_sandbox(sandbox_id)
                    if ref.runtime == RUNTIME_CONCH:
                        if conch_fragment is None:
                            skipped.append({
                                "sandbox_id": sandbox_id,
                                "reason": "no conch.network fragment in request",
                            })
                            continue
                        egress, ingress = conch_fragment
                        result = await self._apply_conch_network_policy_update_unlocked(
                            sandbox_id,
                            egress,
                            ingress,
                            policy_mode,
                            reject_mismatch=False,
                        )
                        skip_reason = "runtime mismatch"
                    else:
                        if process_fragment is None:
                            skipped.append({
                                "sandbox_id": sandbox_id,
                                "reason": "no network fragment in request",
                            })
                            continue
                        egress, ingress = process_fragment
                        result = await self._apply_network_policy_update_unlocked(
                            sandbox_id,
                            egress,
                            ingress,
                            policy_mode,
                            reject_host=False,
                        )
                        skip_reason = "network.mode is host"
                if result is None:
                    skipped.append({
                        "sandbox_id": sandbox_id,
                        "reason": skip_reason,
                    })
                else:
                    updated_ids.append(sandbox_id)
            except SandboxNotFoundError:
                skipped.append({
                    "sandbox_id": sandbox_id,
                    "reason": "sandbox no longer exists",
                })
            except Exception as exc:
                logger.exception(
                    "Failed to update network policy for sandbox %s",
                    sandbox_id,
                )
                failed.append({
                    "sandbox_id": sandbox_id,
                    "error": str(exc) or exc.__class__.__name__,
                })

        return {
            "updated": updated_ids,
            "skipped": skipped,
            "failed": failed,
            "default_updated": update_default_policy,
            "default_policy": default_policy,
        }

    @staticmethod
    def _strip_batch_policy_fragment(
        policy_data: Mapping[str, object] | None,
    ) -> dict[str, object]:
        if policy_data is None:
            raise PolicyValidationError("'policy' is required")
        if not isinstance(policy_data, Mapping):
            raise PolicyValidationError("'policy' must be an object")
        fragment = dict(policy_data)
        fragment.pop("inference_privacy_proxies", None)
        return fragment


    def _extract_hot_update_network_fragments(
        self,
        policy_data: Mapping[str, object],
    ) -> dict[str, tuple[dict[str, object] | None, dict[str, object] | None] | None]:
        """Pull egress/ingress for live sandboxes; ignore other policy fields."""
        result: dict[
            str, tuple[dict[str, object] | None, dict[str, object] | None] | None
        ] = {"network": None, "conch": None}

        network = policy_data.get("network")
        if isinstance(network, Mapping) and (
            "egress" in network or "ingress" in network
        ):
            result["network"] = self._parse_network_directions(
                {
                    key: network[key]
                    for key in ("egress", "ingress")
                    if key in network
                },
                label="network",
                model_cls=NetworkRulePolicy,
            )

        conch = policy_data.get("conch")
        if isinstance(conch, Mapping) and "network" in conch:
            conch_network = conch["network"]
            if not isinstance(conch_network, Mapping):
                raise PolicyValidationError("'policy.conch.network' must be an object")
            if "egress" in conch_network or "ingress" in conch_network:
                result["conch"] = self._parse_network_directions(
                    {
                        key: conch_network[key]
                        for key in ("egress", "ingress")
                        if key in conch_network
                    },
                    label="conch.network",
                    model_cls=ConchDirectionPolicy,
                )
        return result


    def _runtime_for(self, ref: SandboxRef) -> RuntimeAdapter:
        if ref.runtime == RUNTIME_CONCH:
            if self._conch_runtime is None:
                from jiuwenbox.server.runtime.conch import ConchRuntime
                self._conch_runtime = ConchRuntime()
            return self._conch_runtime
        return self.runtime


    @classmethod
    def _parse_direction_fragment(
        cls,
        raw: object,
        *,
        label: str,
        model_cls: type,
    ) -> dict[str, object] | None:
        if raw is None:
            return None
        if not isinstance(raw, Mapping):
            raise PolicyValidationError(f"'{label}' must be an object")
        try:
            model_cls.model_validate(raw)
        except Exception as exc:
            raise PolicyValidationError(f"Invalid {label}: {exc}") from exc
        fields = set(model_cls.model_fields)
        return {key: raw[key] for key in raw if key in fields}


    @classmethod
    def _parse_network_directions(
        cls,
        network: object,
        *,
        label: str,
        model_cls: type,
    ) -> tuple[dict[str, object] | None, dict[str, object] | None]:
        if not isinstance(network, Mapping):
            raise PolicyValidationError(f"'{label}' must be an object")
        unexpected_net = sorted(set(network.keys()) - cls._NETWORK_UPDATE_KEYS)
        if unexpected_net:
            raise PolicyValidationError(
                f"Only {label}.egress/ingress can be updated dynamically; "
                f"unsupported fields: {unexpected_net}"
            )
        if "egress" not in network and "ingress" not in network:
            raise PolicyValidationError(
                f"At least one of {label}.egress or {label}.ingress is required"
            )
        egress = cls._parse_direction_fragment(
            network.get("egress"), label=f"{label}.egress", model_cls=model_cls,
        )
        ingress = cls._parse_direction_fragment(
            network.get("ingress"), label=f"{label}.ingress", model_cls=model_cls,
        )
        return egress, ingress


    @classmethod
    def validate_policy_update_payload(
        cls,
        policy_data: Mapping[str, object] | None,
        *,
        allow_network: bool,
        allow_conch: bool,
        require_any: bool,
    ) -> dict[str, tuple[dict[str, object] | None, dict[str, object] | None] | None]:
        """Validate dynamic network update payload for process and/or Conch."""
        if policy_data is None:
            raise PolicyValidationError("'policy' is required")
        if not isinstance(policy_data, Mapping):
            raise PolicyValidationError("'policy' must be an object")

        allowed: set[str] = set()
        if allow_network:
            allowed.add("network")
        if allow_conch:
            allowed.add("conch")
        unexpected = sorted(set(policy_data.keys()) - allowed)
        if unexpected:
            supported = " / ".join(f"'policy.{key}'" for key in sorted(allowed)) or "none"
            raise PolicyValidationError(
                f"Only {supported} updates are supported in this API; "
                f"unsupported fields: {unexpected}"
            )

        result: dict[
            str, tuple[dict[str, object] | None, dict[str, object] | None] | None
        ] = {"network": None, "conch": None}

        if allow_network and "network" in policy_data:
            result["network"] = cls._parse_network_directions(
                policy_data["network"],
                label="network",
                model_cls=NetworkRulePolicy,
            )

        if allow_conch and "conch" in policy_data:
            conch = policy_data["conch"]
            if not isinstance(conch, Mapping):
                raise PolicyValidationError("'policy.conch' must be an object")
            unexpected_conch = sorted(set(conch.keys()) - cls._CONCH_UPDATE_KEYS)
            if unexpected_conch:
                raise PolicyValidationError(
                    "Only 'policy.conch.network' can be updated dynamically; "
                    f"unsupported fields: {unexpected_conch}"
                )
            if "network" not in conch:
                raise PolicyValidationError("'policy.conch.network' is required")
            result["conch"] = cls._parse_network_directions(
                conch["network"],
                label="conch.network",
                model_cls=ConchDirectionPolicy,
            )

        if require_any and result["network"] is None and result["conch"] is None:
            raise PolicyValidationError(
                "At least one of policy.network or policy.conch.network is required"
            )
        return result


    def _merge_conch_network_rules_update(
        self,
        current: SecurityPolicy,
        egress: dict[str, object] | None,
        ingress: dict[str, object] | None,
        policy_mode: PolicyMode,
    ) -> SecurityPolicy:
        """Apply Conch egress/ingress update onto current effective policy."""
        network_fragment: dict[str, object] = {}
        if egress is not None:
            network_fragment["egress"] = egress
        if ingress is not None:
            network_fragment["ingress"] = ingress
        fragment: dict[str, object] = {
            "conch": {"network": network_fragment},
        }
        return self.policy_engine.merge_policy(
            current, fragment, mode=policy_mode.value,
        )


    def _persist_updated_policy(
        self,
        sandbox_id: str,
        updated: SecurityPolicy,
    ) -> None:
        self._write_policy(sandbox_id, updated)
        self._policies[sandbox_id] = updated
        self.audit.log(
            AuditEventType.POLICY_APPLIED,
            sandbox_id,
            policy_name=updated.name,
        )


    async def _apply_conch_network_policy_update_unlocked(
        self,
        sandbox_id: str,
        egress: dict[str, object] | None,
        ingress: dict[str, object] | None,
        policy_mode: PolicyMode,
        *,
        reject_mismatch: bool,
    ) -> SecurityPolicy | None:
        """Merge and optionally hot-apply Conch network rules for one sandbox."""
        ref = self._get_sandbox(sandbox_id)
        if ref.runtime != RUNTIME_CONCH:
            if reject_mismatch:
                raise PolicyValidationError(
                    f"Sandbox '{sandbox_id}' uses runtime '{ref.runtime}'; "
                    "update policy.network instead of policy.conch.network"
                )
            return None

        current = await self._load_sandbox_policy_unlocked(sandbox_id)
        updated = self._merge_conch_network_rules_update(
            current, egress, ingress, policy_mode,
        )
        # Re-validate Conch network constraints (destination limits, IPv4).
        ConchNetworkPolicy.model_validate(updated.conch.network.model_dump())
        self.policy_engine.validate_policy(updated)

        runtime = self._runtime_for(ref)
        hot_apply = (
            ref.phase == SandboxPhase.READY
            and await runtime.is_running(sandbox_id)
        )
        if hot_apply:
            update_fn = getattr(runtime, "update_network_policy", None)
            if update_fn is None:
                raise SandboxStateError(
                    f"Runtime cannot hot-update Conch network policy for "
                    f"sandbox '{sandbox_id}'"
                )
            await update_fn(sandbox_id, updated.conch.network)
            try:
                self._persist_updated_policy(sandbox_id, updated)
            except Exception:
                try:
                    await update_fn(sandbox_id, current.conch.network)
                except Exception:
                    logger.exception(
                        "Failed to rollback Conch network policy for sandbox %s "
                        "after persist failure",
                        sandbox_id,
                    )
                raise
            return updated

        # STOPPED/ERROR (or not running): persist only; next start applies rules.
        self._persist_updated_policy(sandbox_id, updated)
        return updated


    async def _update_all_network_policies(
        self,
        policy_data: Mapping[str, object] | None,
        policy_mode: PolicyMode = PolicyMode.OVERRIDE,
    ) -> dict[str, object]:
        """Apply the same network update to every registered sandbox.

        Request-body validation failures raise before any sandbox is touched.
        Per-sandbox host-mode sandboxes are skipped; other failures are
        collected without aborting the batch.
        """
        egress, ingress = self.validate_network_policy_update(policy_data)

        async with self._lock:
            sandbox_ids = list(self._sandboxes.keys())

        updated_ids: list[str] = []
        skipped: list[dict[str, str]] = []
        failed: list[dict[str, str]] = []

        for sandbox_id in sandbox_ids:
            try:
                async with self._lock:
                    result = await self._apply_network_policy_update_unlocked(
                        sandbox_id,
                        egress,
                        ingress,
                        policy_mode,
                        reject_host=False,
                    )
                if result is None:
                    skipped.append({
                        "sandbox_id": sandbox_id,
                        "reason": "network.mode is host",
                    })
                else:
                    updated_ids.append(sandbox_id)
            except SandboxNotFoundError:
                # Deleted between snapshot and update — treat as skip.
                skipped.append({
                    "sandbox_id": sandbox_id,
                    "reason": "sandbox no longer exists",
                })
            except Exception as exc:
                logger.exception(
                    "Failed to update network policy for sandbox %s",
                    sandbox_id,
                )
                failed.append({
                    "sandbox_id": sandbox_id,
                    "error": str(exc) or exc.__class__.__name__,
                })

        return {
            "updated": updated_ids,
            "skipped": skipped,
            "failed": failed,
        }

    async def _update_process_policy(
        self,
        sandbox_id: str,
        policy_data: Mapping[str, object] | None,
        policy_mode: PolicyMode = PolicyMode.OVERRIDE,
    ) -> SecurityPolicy:
        """Update network ingress/egress for a single sandbox."""
        egress, ingress = self.validate_network_policy_update(policy_data)
        async with self._lock:
            updated = await self._apply_network_policy_update_unlocked(
                sandbox_id,
                egress,
                ingress,
                policy_mode,
                reject_host=True,
            )
            if updated is None:
                raise SandboxStateError(
                    f"Failed to update network policy for sandbox '{sandbox_id}'"
                )
            return updated
