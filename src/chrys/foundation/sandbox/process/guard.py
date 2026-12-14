# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Adapt the built-in file-access runtime to the process guard interface."""

from __future__ import annotations

import contextlib
import contextvars
from dataclasses import replace
from typing import TYPE_CHECKING

from chrys.foundation import guard as core_guard
from chrys.foundation.sandbox.process import client as sandbox_client
from chrys.foundation.sandbox.process import launch

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Generator, Mapping
    from pathlib import Path

    from chrys.foundation.guard import Decision


class SandboxGuard:
    """The live sandbox of this process, or the status of one that was asked for and isn't running here."""

    def active_runtime(self) -> sandbox_client.Runtime | None:
        return sandbox_client.runtime()

    @property
    def active(self) -> bool:
        return sandbox_client.runtime() is not None

    def status(self) -> core_guard.GuardStatus:
        st = sandbox_client.status()
        from chrys.foundation.sandbox.process.backends import current_backend

        return replace(st, reasons=list(st.reasons), capabilities=dict(current_backend().capabilities))

    def session_scope(
        self, session_id: str | None, roots: list[str], cwd: str | None
    ) -> contextlib.AbstractContextManager[None]:
        from chrys.foundation.sandbox.process.reads import session_scope

        return session_scope(session_id, roots, cwd)

    def approval_preview_context(self) -> contextvars.Context:
        """Carry only this tool call's file scope into the preview thread."""
        context = contextvars.Context()
        context.run(sandbox_client.current_scope.set, sandbox_client.current_scope.get())
        return context

    @contextlib.contextmanager
    def host_storage(self) -> Generator[None]:
        """Restore the caller's scope as soon as the host's storage operation returns."""
        with sandbox_client.current_scope.set(None):
            yield

    @contextlib.contextmanager
    def skill_resource_read(self, path: Path | None) -> Generator[None]:
        """Identify the single catalog resource passed to the reader thread."""
        with sandbox_client.skill_resource_path.set(str(path) if path is not None else None):
            yield

    def user_reads(self) -> contextlib.AbstractContextManager[None]:
        return sandbox_client.user_reads()

    def workspace_reads(
        self, roots: tuple[str, ...], *, snapshot_session: str | None = None
    ) -> contextlib.AbstractContextManager[None]:
        rt = self.active_runtime()
        return (
            rt.workspace_reads(roots, snapshot_session=snapshot_session) if rt is not None else contextlib.nullcontext()
        )

    def workdir_config_reads(self, path: Path) -> contextlib.AbstractContextManager[None]:
        return sandbox_client.workdir_config_reads(path)

    def launching_configured(
        self,
        command: str | None = None,
        args: tuple[str, ...] | list[str] = (),
        cwd: str | None = None,
        *,
        env: Mapping[str, str] | None = None,
        reads: list[str] | tuple[str, ...] = (),
        writes: list[str] | tuple[str, ...] = (),
        workspace_roots: tuple[str, ...] = (),
        agent_directories: tuple[str, ...] = (),
        verify_exec: bool = False,
    ) -> contextlib.AbstractContextManager[Callable[[], Awaitable[None]] | None]:
        paths = launch.configured_program_paths(command, args, cwd, env=env) if command else []
        return launch.launching_configured(
            [*paths, *reads],
            writes=writes,
            workspace_roots=workspace_roots,
            agent_directories=agent_directories,
            verify_exec=verify_exec and self.active,
        )

    def controlling_terminal(self) -> contextlib.AbstractContextManager[None]:
        return launch.controlling_terminal()

    def walk_start(self, directory: str) -> str | None:
        return sandbox_client.walk_start(directory)


GUARD = SandboxGuard()


def install(argv: list[str], decision: Decision, config_dir: Path) -> SandboxGuard:
    """Start the sandbox for this process (iCode decided it is wanted); the guard to install."""
    from chrys.foundation.sandbox.process import bootstrap

    # status() returns snapshots. Attach diagnostics to the live status once.
    status = bootstrap.start(argv, decision, config_dir)
    runtime = sandbox_client.runtime()
    diagnostics = runtime.status if runtime is not None else status
    diagnostics.reasons.extend(decision.configuration_warnings)
    return GUARD
