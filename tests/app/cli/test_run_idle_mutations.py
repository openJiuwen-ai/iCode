# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""When ``icode run`` starts deleting ``mutations/`` file backups of inactive sessions."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import pytest

from chrys.app.cli import headless
from chrys.app.cli import run as run_cli
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.events.types import Event
from chrys.orchestration.session_host import HeadlessRunResult, SessionNotFoundError
from tests.app.cli.test_run import FakeHost, _patch_runtime, _prepared_runtime


@pytest.mark.parametrize("restore_fails", [False, True])
def test_cleanup_starts_once_and_only_after_a_requested_session_was_restored(
    monkeypatch: pytest.MonkeyPatch, restore_fails: bool
) -> None:
    _patch_runtime(monkeypatch)
    prepared = _prepared_runtime()
    calls: list[tuple[LoadedSettings, Path, tuple[int, int] | None]] = []

    class RestoringHost(FakeHost):
        async def start(self) -> None:
            assert calls == []
            if restore_fails:
                raise SessionNotFoundError("missing")
            await super().start()

        async def run_until_final(
            self,
            prompt: str,
            *,
            timeout: float | None = None,
            on_event: Callable[[Event], None] | None = None,
        ) -> HeadlessRunResult:
            assert calls == [(prepared.loaded, self.sessions_root, self.sessions_root_identity)]
            return await super().run_until_final(prompt, timeout=timeout, on_event=on_event)

    monkeypatch.setattr(headless, "prepare_runtime", lambda **_kwargs: prepared)
    monkeypatch.setattr(run_cli, "ChrysSessionHost", RestoringHost)
    monkeypatch.setattr(
        run_cli,
        "start_idle_mutation_cleanup",
        lambda loaded, sessions_dir, *, opened_identity=None: calls.append((loaded, sessions_dir, opened_identity)),
    )

    result = run_cli.main(["hello", "--agent", "Code", "--session", "abcdef123456", "--quiet"])

    assert (result, calls) == ((1, []) if restore_fails else (0, [(prepared.loaded, Path("host-sessions"), (1, 2))]))
