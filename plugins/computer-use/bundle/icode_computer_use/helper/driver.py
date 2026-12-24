# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""JSONL stdio ``HelperDriver`` with orthogonal OS-ownership liveness, late-spawn reaping, and bounded frames.

Closing rejects requests but never hides a live process or owned spawn. Reap late children
before releasing the lease. Join the reader before closing stdout to avoid Windows deadlocks.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import tempfile
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

from .. import protocol as p
from ..policy import ComputerConfig, Owner
from ..protocol import ComputerError
from . import _wire as w
from ._wire import MAX_SCREENSHOT_BYTES
from .process import ChildProcess, discover_helper, spawn_helper

logger = logging.getLogger(__name__)

MAX_RPC_LINE_BYTES = 32 * 1024 * 1024  # 32 MiB ceiling per JSONL reply frame
_IO_CONTROL_METHODS: frozenset[str] = frozenset({"cancel", "shutdown"})

__all__ = ["MAX_RPC_LINE_BYTES", "MAX_SCREENSHOT_BYTES", "HelperDriver"]


class HelperDriver:
    """Drives one ``icode-cua-helper`` subprocess via newline-delimited JSON-RPC over stdin/stdout."""

    def __init__(self, owner: Owner, config: ComputerConfig, *, helper_argv: Sequence[str] | None = None) -> None:
        self._owner = owner
        self._config = config
        self._helper_argv = list(helper_argv) if helper_argv is not None else None
        self._proc: ChildProcess | None = None
        self._proc_lock = threading.Lock()
        self._spawn_inflight = False
        self._spawn_done = threading.Event()
        self._spawn_done.set()
        self._spawn_task: asyncio.Task[ChildProcess] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._on_disconnect: Callable[[], None] | None = None
        self._disconnect_notified = False
        self._disconnected = False
        self._closing = False
        self._state: p.DesktopState | None = None
        self._capabilities: tuple[str, ...] = ()
        self._view_id = ""
        self._next_id = 0
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._unsettled_rpcs: set[int] = set()
        self._cancelled_rpc_ids: set[int] = set()
        self._pending_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._reader_thread: threading.Thread | None = None
        self._log_dir: Path | None = None
        self._finalize_lock = threading.Lock()

    @property
    def pid(self) -> int | None:
        with self._proc_lock:
            return self._proc.pid if self._proc is not None else None

    @property
    def is_open(self) -> bool:
        """True while a spawn is pending OR an OS process tree is still alive (NEVER masked by ``_closing``)."""
        with self._proc_lock:
            if self._spawn_inflight:
                return True
            proc = self._proc
        return proc is not None and proc.alive

    @property
    def is_connected(self) -> bool:
        """O(1) non-blocking check: True while open and stdout has not hit EOF (never probes ``proc.stdout``)."""
        with self._proc_lock:
            if self._closing or self._disconnected:
                return False
            if self._spawn_inflight:
                return True
            proc = self._proc
        return proc is not None and proc.alive

    def peek_state(self) -> p.DesktopState | None:
        with self._proc_lock:
            return None if self._closing or self._disconnected else self._state

    def _resolve_argv(self) -> list[str]:
        if self._helper_argv is not None:
            return list(self._helper_argv)
        binary = discover_helper(self._config.helper_path)
        if binary is None:
            raise ComputerError(
                "unavailable",
                "Native CUA helper binary ('icode-cua-helper') not found. Run 'icode-cua-setup --build', "
                "'icode-cua-setup --install-from <path-or-https-url> --sha256 <hex>', or set ICODE_CUA_HELPER.",
            )
        return [str(binary)]

    def _spawn_owned_sync(self, argv: list[str], log_path: Path) -> ChildProcess:
        """Worker thread: run ``spawn_helper`` and atomically hand off or reap if closed while spawning."""
        try:
            proc = spawn_helper(argv, log_path=log_path)
        except BaseException:
            with self._proc_lock:
                self._spawn_inflight = False
                self._spawn_done.set()
            raise

        with self._proc_lock:
            self._proc = proc
            closing_already = self._closing
            self._spawn_inflight = False
            self._spawn_done.set()

        if closing_already:
            # Late-arriving spawn after cancel/close: reap synchronously right here.
            proc.terminate_tree_sync(timeout=3.0)
            self.finalize_exit()
            raise ComputerError("unavailable", "Native CUA helper closed during startup.")
        return proc

    async def start(self, *, on_disconnect: Callable[[], None] | None = None) -> None:
        with self._proc_lock:
            if self._proc is not None or self._spawn_inflight:
                raise ComputerError("unavailable", "HelperDriver was already started.")
            self._closing = False
            self._disconnect_notified = False
            self._disconnected = False
            self._spawn_inflight = True
            self._spawn_done.clear()

        self._loop = asyncio.get_running_loop()
        self._on_disconnect = on_disconnect
        try:
            argv = self._resolve_argv()
            self._log_dir = Path(tempfile.mkdtemp(prefix="icode-cua-helper-"))
            log_path = self._log_dir / "helper.stderr.log"
        except BaseException:
            with self._proc_lock:
                self._spawn_inflight = False
                self._spawn_done.set()
            await asyncio.to_thread(self.finalize_exit)
            raise

        spawn_task: asyncio.Task[ChildProcess] = asyncio.ensure_future(
            asyncio.to_thread(self._spawn_owned_sync, argv, log_path)
        )
        self._spawn_task = spawn_task
        spawn_task.add_done_callback(lambda t: None if t.cancelled() else t.exception())

        try:
            proc = await asyncio.shield(spawn_task)
            with self._proc_lock:
                if self._closing:
                    raise ComputerError("unavailable", "Native CUA helper closed during startup.")
            self._reader_thread = threading.Thread(
                target=self._reader_main,
                args=(proc,),
                name=f"cua-helper-reader-{proc.pid}",
                daemon=True,
            )
            self._reader_thread.start()
            hello_params = {
                "allow_elevated": self._config.allow_elevated,
                "local_refresh": self._config.local_refresh and self._config.incremental,
                "allow_agent_host": self._config.allow_agent_host,
                "blocked_apps": sorted(self._config.blocked_apps),
                "allowed_apps": sorted(self._config.allowed_apps),
                "blocked_hotkeys": sorted(self._config.blocked_hotkeys),
            }
            hello = await self._rpc("hello", hello_params)
            self._capabilities = w.parse_capabilities(hello)
            logger.debug("CUA protocol=%s capabilities=%s", hello.get("protocol_version", "legacy"), self._capabilities)
            self._publish(hello)
        except BaseException:
            with self._proc_lock:
                self._closing = True
            with contextlib.suppress(BaseException):
                # Never lose cancellation or original startup error; late-spawn reaper stays armed.
                await self.close()
            raise

    def _notify_disconnect(self) -> None:
        if self._closing or self._disconnect_notified:
            return
        self._disconnect_notified = True
        cb = self._on_disconnect
        loop = self._loop
        if cb is not None and loop is not None and not loop.is_closed():
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(cb)

    def _fail_all_pending(self, reason: str) -> None:
        with self._pending_lock:
            pending = list(self._pending.values())
            self._pending.clear()
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        for fut in pending:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(
                    lambda f=fut: None if f.done() else f.set_exception(ComputerError("unavailable", reason))
                )

    def _reader_main(self, proc: ChildProcess) -> None:
        fail_reason = "Native CUA helper process disconnected unexpectedly."
        try:
            for line, eof_after in w.iter_jsonl_frames(proc.stdout, max_line_bytes=MAX_RPC_LINE_BYTES):
                if eof_after:
                    # Mark disconnected BEFORE publishing the reply future (strict happens-before).
                    with self._proc_lock:
                        self._disconnected = True
                try:
                    msg = json.loads(line.decode("utf-8"))
                except UnicodeDecodeError, json.JSONDecodeError:
                    logger.warning("Ignoring malformed JSON line from CUA helper (pid=%d)", proc.pid)
                    continue
                if not isinstance(msg, dict) or type(msg.get("id")) is not int:
                    logger.warning("Ignoring malformed RPC message from CUA helper (pid=%d)", proc.pid)
                    continue
                req_id = msg["id"]
                with self._pending_lock:
                    fut = self._pending.pop(req_id, None)
                    self._unsettled_rpcs.discard(req_id)
                    self._cancelled_rpc_ids.discard(req_id)
                loop = self._loop
                if fut is not None and loop is not None and not loop.is_closed():
                    with contextlib.suppress(RuntimeError):
                        loop.call_soon_threadsafe(lambda f=fut, m=msg: None if f.done() else f.set_result(m))
        except w.FrameTooLargeError:
            logger.error(
                "CUA helper (pid=%d) exceeded max RPC line size (%d bytes); terminating",
                proc.pid,
                MAX_RPC_LINE_BYTES,
            )
            with self._proc_lock:
                self._disconnected = True
            fail_reason = "Native CUA helper reply exceeded maximum frame size."
            proc.terminate_tree_sync(timeout=2.0)
        except OSError, ValueError:
            pass
        finally:
            # Mark disconnected under _proc_lock BEFORE draining _pending so _rpc() can never orphan a future.
            with self._proc_lock:
                self._disconnected = True
                closing = self._closing
                if self._reader_thread is threading.current_thread():
                    self._reader_thread = None
            self._fail_all_pending(fail_reason)
            if closing and not proc.alive:
                # The event loop can already be gone after synchronous shutdown.
                self.finalize_exit()
            self._notify_disconnect()

    def _write_line(self, proc: ChildProcess, req_id: int, is_control: bool, payload: bytes) -> None:
        with self._write_lock:
            with self._proc_lock:
                cur_proc = self._proc
                closing = self._closing
                disconnected = self._disconnected
            if cur_proc is not proc or not proc.alive:
                raise ComputerError("unavailable", "Native CUA helper is not running.")
            if disconnected:
                raise ComputerError("unavailable", "Native CUA helper disconnected.")
            if not is_control:
                with self._pending_lock:
                    cancelled = req_id in self._cancelled_rpc_ids
                if closing or cancelled:
                    raise ComputerError("unavailable", "Native CUA helper RPC cancelled before write.")
            view = memoryview(payload)
            written = 0
            try:
                while written < len(view):
                    n = proc.stdin.write(view[written:])
                    if n is None or n <= 0:
                        raise OSError("Short write (0 bytes) to CUA helper stdin.")
                    written += n
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                raise ComputerError("unavailable", f"Failed writing to CUA helper: {exc}") from exc

    async def _rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        is_control = method in _IO_CONTROL_METHODS
        with self._proc_lock:
            closing, disconnected, proc = self._closing, self._disconnected, self._proc
        if closing and not is_control:
            raise ComputerError("unavailable", "Native CUA helper is closing.")
        if disconnected:
            raise ComputerError("unavailable", "Native CUA helper disconnected.")
        loop = self._loop
        if proc is None or loop is None or not proc.alive:
            raise ComputerError("unavailable", "Native CUA helper is not running.")
        with self._pending_lock:
            self._next_id += 1
            req_id = self._next_id
        # Serialize BEFORE registering pending/unsettled state so lone surrogates never leak RPC slots.
        try:
            wire = (json.dumps({"id": req_id, "method": method, "params": params}, ensure_ascii=False) + "\n").encode(
                "utf-8"
            )
        except (TypeError, ValueError, UnicodeEncodeError) as exc:
            raise ComputerError("bad_request", f"Invalid RPC payload for {method!r}: {exc}") from exc
        # Canonical lock order (_proc_lock -> _pending_lock) eliminates disconnect TOCTOU orphans.
        with self._proc_lock:
            if self._disconnected or (self._closing and not is_control) or self._proc is not proc or not proc.alive:
                raise ComputerError("unavailable", "Native CUA helper disconnected.")
            with self._pending_lock:
                fut: asyncio.Future[dict[str, Any]] = loop.create_future()
                self._pending[req_id] = fut
                if not is_control:
                    self._unsettled_rpcs.add(req_id)
        # Even a failed RPC can have replaced the helper's live observation.
        if method in {"observe", "act", "app", "wait"}:
            self._state = None
            self._view_id = ""
        try:
            await asyncio.to_thread(self._write_line, proc, req_id, is_control, wire)
            reply = await fut
        except BaseException:
            if not fut.cancel() and not fut.cancelled():
                fut.exception()
            with self._pending_lock:
                self._pending.pop(req_id, None)
                if not is_control and req_id in self._unsettled_rpcs:
                    self._cancelled_rpc_ids.add(req_id)
            raise
        return w.parse_reply(reply, method)

    def _publish(
        self,
        reply: Mapping[str, Any],
        *,
        listing: bool = False,
        baseline: p.DesktopState | None = None,
        frame: p.Frame | None = None,
    ) -> p.DesktopState:
        state = w.parse_state(reply.get("state"), baseline=baseline)
        if not listing:
            self._view_id = secrets.token_hex(6) if state.elements else ""
        published = replace(
            state,
            frame=frame,
            view_id="" if listing else self._view_id,
            input_mode="uia_only" if self._config.block_system_input or self._config.guarded_actions else "uia+hid",
            capabilities=self._capabilities,
            guarded_actions=self._config.guarded_actions,
            required_checks=self._config.required_checks,
        )
        if not listing or not (self._state and (self._state.view_id or self._state.frame)):
            self._state = published
        return published

    async def list_apps(self) -> p.AppListOutcome:
        res = await self._rpc("list_apps", {})
        state = self._publish(res, listing=True)
        windows = (
            tuple(w.parse_window(row) for row in res.get("windows", ()) if isinstance(row, Mapping)) or state.windows
        )
        return p.AppListOutcome(state=state, windows=windows)

    async def observe(self, request: p.ObserveRequest) -> p.ObserveOutcome:
        started = time.monotonic()
        res = await self._rpc("observe", w.observe_params(request, self._capabilities))
        received = time.monotonic()
        frame = None
        shot: p.ScreenshotOutcome | None = None
        shot_raw = res.get("screenshot")
        if isinstance(shot_raw, Mapping) and shot_raw.get("data_base64"):
            shot = await asyncio.to_thread(w.decode_screenshot_sync, shot_raw, request.region)
            rpc_ms, dec_ms = (received - started) * 1000, (time.monotonic() - received) * 1000
            logger.debug("CUA observe rpc_ms=%.1f decode_ms=%.1f bytes=%d", rpc_ms, dec_ms, len(shot.data))
            if (request.window_id or request.app_id) and "targeted_hid" in self._capabilities:
                bounds = p.Bounds(shot.origin_x, shot.origin_y, shot.width, shot.height)
                frame = p.Frame(secrets.token_hex(6), bounds, shot.zoom)
        state = self._publish(res, frame=frame)
        req_win = p.normalize_window_id(request.window_id)
        if frame and (
            not state.target_window_id or (req_win and req_win != p.normalize_window_id(state.target_window_id))
        ):
            self._state = None
            self._view_id = ""
            raise ComputerError("stale_ref", "Screenshot window changed. Observe the target again.")
        return p.ObserveOutcome(state=state, mode=request.mode, screenshot=shot, max_chars=request.max_chars)

    async def act(
        self,
        steps: Sequence[p.NormalizedStep],
        *,
        block_system_input: bool = False,
        track_refs: tuple[str, ...] = (),
        require_full_refresh: bool = False,
    ) -> p.ActionOutcome:
        baseline = self._state if self._config.incremental else None
        res = await self._rpc(
            "act",
            {
                "delta_base": w.delta_base(baseline),
                "steps": w.prepare_batch(steps, self._view_id, self._capabilities, track_refs=track_refs),
                "track_refs": track_refs,
                "block_system_input": block_system_input
                or self._config.block_system_input
                or bool(self._config.guarded_actions),
                "semantic_continuation": self._config.semantic_continuation,
                "allow_elevated": self._config.allow_elevated,
                "require_full_refresh": require_full_refresh,
            },
        )
        outcome = w.parse_batch(res, p.DesktopState(), steps)
        return replace(outcome, state=self._publish(res, baseline=baseline))

    async def app(
        self, *, action: p.AppAction, app_id: str = "", window_id: str = "", app_name: str = ""
    ) -> p.ActionOutcome:
        params = {
            "action": action,
            "app_id": app_id,
            "window_id": window_id,
            "app_name": app_name,
            "allow_elevated": self._config.allow_elevated,
        }
        res = await self._rpc("app", params)
        return w.parse_app(res, self._publish(res), action, window_id)

    async def clipboard(self, *, action: p.ClipboardAction, text: str = "") -> p.ClipboardOutcome:
        res = await self._rpc("clipboard", {"action": action, "text": text})
        return p.ClipboardOutcome(
            action=action,
            text=str(res.get("text", text if action == "write" else "")),
            truncated=bool(res.get("truncated", False)),
        )

    async def wait(self, request: p.WaitRequest) -> p.ActionOutcome:
        w.require_role_support(request.match_role, self._capabilities)
        params = {
            "until": request.until,
            "match_role": request.match_role,
            "app_id": request.app_id,
            "window_id": request.window_id,
            "text": request.text,
            "timeout_ms": request.timeout_ms,
        }
        res = await self._rpc("wait", params)
        state = self._publish(res)
        warning = str(res.get("warning", ""))
        status = "timeout" if warning else "elapsed" if request.until == "delay" else "matched"
        return p.ActionOutcome(state=state, warning=warning, wait_status=status)

    async def cancel_inflight(self) -> None:
        """Send cooperative ``cancel`` signal to the helper's IO control thread."""
        with self._proc_lock:
            proc, disconnected = self._proc, self._disconnected
        if proc is None or disconnected or not proc.alive:
            return
        with contextlib.suppress(Exception):
            await asyncio.wait_for(self._rpc("cancel", {}), timeout=1.0)

    async def release_held_inputs(self) -> None:
        with self._proc_lock:
            proc, disconnected = self._proc, self._disconnected
        if proc is None or disconnected or not proc.alive:
            raise ComputerError("unavailable", "Native CUA helper is not running.")
        res = await self._rpc("release_held_inputs", {})
        if not res.get("released", False):
            raise ComputerError("unavailable", "Native CUA helper failed to release all held inputs.")

    def _join_reader(self) -> None:
        with self._proc_lock:
            thread = self._reader_thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=1.0)
            if not thread.is_alive():
                with self._proc_lock:
                    if self._reader_thread is thread:
                        self._reader_thread = None

    async def close(self) -> None:
        with self._proc_lock:
            self._closing = True
            spawn_task = self._spawn_task
        with self._pending_lock:
            had_inflight = bool(self._pending or self._unsettled_rpcs or self._cancelled_rpc_ids)
        self._fail_all_pending("Native CUA helper closed.")

        if spawn_task is not None:
            if not spawn_task.done():
                with contextlib.suppress(BaseException):
                    await asyncio.wait_for(asyncio.shield(spawn_task), timeout=5.0)
            if spawn_task.done():
                self._spawn_task = None

        with self._proc_lock:
            proc = self._proc
            can_rpc = not self._disconnected and self._reader_thread is not None
        if proc is None:
            if not self.is_open:
                await asyncio.to_thread(self.finalize_exit)
            return

        shutdown_cleanup_err: ComputerError | None = None
        if proc.alive:
            if can_rpc:
                total_timeout = 1.2 if had_inflight else 2.0
                if had_inflight:
                    await self.cancel_inflight()
                deadline = time.monotonic() + total_timeout
                rpc_task: asyncio.Task[dict[str, Any]] = asyncio.create_task(self._rpc("shutdown", {}))
                exit_task: asyncio.Task[bool] = asyncio.create_task(proc.wait_for_exit(timeout=total_timeout))
                try:
                    while not (rpc_task.done() and exit_task.done()):
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            break
                        pending_tasks: set[asyncio.Task[Any]] = {t for t in (rpc_task, exit_task) if not t.done()}
                        await asyncio.wait(pending_tasks, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
                        if exit_task.done() and not rpc_task.done():
                            settle = min(0.15, max(0.0, deadline - time.monotonic()))
                            if settle > 0:
                                await asyncio.wait({rpc_task}, timeout=settle)
                            break
                finally:
                    for task in (rpc_task, exit_task):
                        if not task.done():
                            task.cancel()
                    with contextlib.suppress(BaseException):
                        await asyncio.gather(rpc_task, exit_task, return_exceptions=True)
                rpc_done = rpc_task.done() and not rpc_task.cancelled()
                rpc_exc = rpc_task.exception() if rpc_done else None
                rpc_res = rpc_task.result() if (rpc_done and rpc_exc is None) else None
                shutdown_cleanup_err = w.classify_shutdown_outcome(done=rpc_done, result=rpc_res, exc=rpc_exc)
                if proc.alive:
                    await proc.terminate_tree(timeout=3.0)
            else:
                await proc.terminate_tree(timeout=3.0)

        self._fail_all_pending("Native CUA helper closed.")
        if not proc.alive:
            await asyncio.to_thread(self.finalize_exit)
            if shutdown_cleanup_err is not None:
                raise shutdown_cleanup_err

    def terminate_sync(self) -> None:
        with self._proc_lock:
            self._closing = True
            inflight = self._spawn_inflight
        if inflight:
            self._spawn_done.wait(timeout=2.0)
        with self._proc_lock:
            proc = self._proc
        if proc is not None and proc.alive:
            proc.terminate_tree_sync(timeout=3.0)
        self._fail_all_pending("Native CUA helper terminated.")
        self.finalize_exit()

    def finalize_exit(self) -> None:
        """Worker-only, idempotent cleanup shared by immediate and deferred reaping."""
        if self.is_open:
            return
        # The reader can itself be finalizing. Never hold its cleanup lock across join.
        self._join_reader()
        with self._finalize_lock:
            with self._proc_lock:
                proc = self._proc if self._reader_thread is None else None
                if proc is not None:
                    self._proc = None
            if proc is not None:
                proc.close_stdout()
            self._cleanup_log_dir()

    def _cleanup_log_dir(self) -> None:
        log_dir = self._log_dir
        if log_dir is None:
            return
        deadline = time.monotonic() + 0.5
        while True:
            try:
                for entry in log_dir.iterdir():
                    entry.unlink(missing_ok=True)
                log_dir.rmdir()
                self._log_dir = None
                return
            except FileNotFoundError:
                self._log_dir = None
                return
            except OSError:
                if time.monotonic() >= deadline:
                    return
                time.sleep(0.03)
