# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exercise Textual's actual I/O threads without hanging the test runner on regression."""

from __future__ import annotations

import io
import os
import signal
import subprocess
import sys
from types import SimpleNamespace

import pytest

from tests.support.paths import REPO_ROOT
from tests.support.waiting import ENGINE_TURN_TIMEOUT

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX terminal driver")


def _run_pty_case(case: str) -> None:
    import termios
    import threading

    from textual.app import App
    from textual.drivers._writer_thread import MAX_QUEUED_WRITES

    from chrys.app.tui.app import ChrysApp, _reset_terminal_title_after_run, _restore_terminal_after_run
    from chrys.app.tui.terminal.posix_driver import PosixDriver
    from chrys.foundation.patches import textual_extended_keys

    textual_extended_keys.apply_runtime_patch()
    errors = []
    threading.excepthook = errors.append

    # A separate PTY for each half proves neither relies on the other to quit.
    # No controlling terminal, so no SIGHUP can rescue a missed EOF or EIO.
    lose_output = case in ("write", "error")
    input_master, input_slave = os.openpty()
    if lose_output or case == "late":
        output_master, output_slave = os.openpty()
        # Use real stderr to catch exit code 120 from an unflushed buffer.
        os.dup2(output_slave, 2)
        os.close(output_slave)
    # In healthy cases the parent drains stderr while Textual is running.

    def local_mode() -> int:
        return termios.tcgetattr(input_slave)[3] & (termios.ECHO | termios.ICANON | termios.ISIG)

    cooked = local_mode()
    driver_class = ChrysApp.get_driver_class(ChrysApp.__new__(ChrysApp))
    assert driver_class is PosixDriver

    def io_threads() -> list[str]:
        return sorted(t.name for t in threading.enumerate() if t.name in ("textual-input", "textual-output"))

    checks = {
        "start-cont": ["success"],
        "start-retry": ["interrupted", "success"],
        "start-suspend": ["interrupted", "success"],
        "start-bg": ["bg", "interrupted", "success"],
        "start-failure": ["interrupted", "interrupted"],
    }.get(case)
    if checks is not None:
        # Inject SIGCONT at the foreground check, before Textual assigns the writer.
        tcsetattr = termios.tcsetattr

        if case == "start-suspend":
            from textual.drivers.linux_driver import LinuxDriver

            def suspend(driver, *_: object) -> None:
                # Observe the handoff without actually stopping the test process.
                assert io_threads() == ["textual-input", "textual-output"]
                driver._app.exit()

            LinuxDriver._sigtstp_application = suspend

        def check_foreground(*args) -> None:
            assert checks, "unexpected startup retry"
            step = checks.pop(0)
            if step == "success":
                termios.tcsetattr = tcsetattr
                tcsetattr(*args)
                if case == "start-suspend":
                    signal.raise_signal(signal.SIGTSTP)
            else:
                os.tcgetpgrp = lambda fd: os.getpgrp() + (step == "bg")
            signal.raise_signal(signal.SIGCONT)
            assert not io_threads()
            if step != "success":
                raise termios.error(5, "interrupted foreground check")

        termios.tcsetattr = check_foreground

    class Probe(App):
        unmounted = False

        def on_mount(self) -> None:
            if case in ("start-failure", "start-suspend"):
                return  # Wait for the deferred exit or suspend callback.
            if checks is not None:
                assert io_threads() == ["textual-input", "textual-output"]
                assert not local_mode() & termios.ICANON
            if case == "input":
                os.close(input_master)
            elif case == "healthy-error":
                self.exit(return_code=1, message="workspace failed")
            elif lose_output:
                os.close(output_master)
                if case == "error":
                    self.exit(return_code=1, message="workspace failed")
                    return
                # The event loop cannot service exit() until this returns.
                for _ in range(MAX_QUEUED_WRITES + 2):
                    self._driver.write("frame\n")
            else:
                if case in ("resume", "resume-failure"):
                    with self.suspend():
                        assert local_mode() == cooked
                        if case == "resume-failure":
                            from unittest.mock import patch

                            # Simulate a hangup during the foreground check.
                            self.failure = patch.object(termios, "tcgetattr", side_effect=termios.error(5, "EIO"))
                            self.failure.start()
                    if case == "resume-failure":
                        self.failure.stop()
                        for _ in range(MAX_QUEUED_WRITES + 2):
                            self._driver.write("frame")
                        return
                    assert not local_mode() & termios.ICANON
                    signal.raise_signal(signal.SIGCONT)
                self.exit()

        def on_unmount(self) -> None:
            if case == "resume":
                signal.raise_signal(signal.SIGCONT)
            self.unmounted = True

    with os.fdopen(input_slave) as stdin:
        sys.__stdin__ = stdin
        app = Probe(driver_class=driver_class)
        if case not in ("error", "healthy-error"):
            app.error_console.file = sys.stdout
        app.run(size=(20, 5))
        assert not errors, errors
        assert app.unmounted and app.return_code == (1 if case in ("error", "healthy-error") else 0)
        assert not io_threads()
        assert not checks, "expected another foreground check"
        if case != "input":
            assert local_mode() == cooked
            os.close(input_master)
        if case == "late":
            os.close(output_master)
        if lose_output or case in ("late", "healthy-error"):
            _restore_terminal_after_run(app)
            _reset_terminal_title_after_run()
        else:
            sys.stderr.write("after\n")


@pytest.mark.parametrize(
    "case",
    [
        "input",
        "write",
        "normal",
        "error",
        "healthy-error",
        "late",
        "resume",
        "resume-failure",
        "start-cont",
        "start-retry",
        "start-suspend",
        "start-bg",
        "start-failure",
    ],
)
def test_terminal_shutdown(case: str) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            f"from {__name__} import _run_pty_case; _run_pty_case({case!r})",
        ],
        check=False,
        cwd=REPO_ROOT,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=ENGINE_TURN_TIMEOUT,
        env={key: value for key, value in os.environ.items() if key != "TEXTUAL_DRIVER"},
    )
    assert result.returncode == 0, result.stdout + result.stderr
    if case == "healthy-error":
        assert "workspace failed" in result.stderr
        assert result.stderr.count("\x1b[?1049l") == 1
    if case in (
        "input",
        "normal",
        "resume",
        "resume-failure",
        "start-cont",
        "start-retry",
        "start-suspend",
        "start-bg",
    ):
        count = 2 if case == "resume" else 1
        assert result.stderr.count("\x1b[?1049h") == result.stderr.count("\x1b[?1049l") == count
        assert result.stderr.endswith("after\n")


@pytest.mark.parametrize("tty", [True, False])
def test_partial_utf8_and_pending_escape_at_eof(monkeypatch: pytest.MonkeyPatch, tty: bool) -> None:
    from textual import _parser
    from textual.events import Key

    from chrys.app.tui.terminal import posix_driver

    monkeypatch.setattr(_parser, "get_time", lambda: 1.0)
    chunks = iter([b"\xe4", None, b"\xbd\xa0\x1b", b""])

    def read(*_: object) -> bytes:
        data = next(chunks)
        if data is None:
            raise BlockingIOError
        return data

    monkeypatch.setattr(posix_driver, "os", SimpleNamespace(read=read))
    monkeypatch.setattr(posix_driver, "select", SimpleNamespace(select=lambda *_: ([1], [], [])))
    messages = []
    driver = SimpleNamespace(
        _debug=False,
        exit_event=SimpleNamespace(is_set=lambda: False),
        input_tty=tty,
        fileno=1,
        process_message=messages.append,
        _request_exit=lambda: messages.append("exit"),
    )
    posix_driver.PosixDriver.run_input_thread(driver)
    assert len(messages) == 2
    assert isinstance(messages[0], Key) and messages[0].character == "你"
    if tty:
        assert messages[1] == "exit"
    else:
        assert isinstance(messages[1], Key) and messages[1].key == "escape"


def test_custom_output_preserves_writes_and_survives_flush_failure() -> None:
    from chrys.app.tui.terminal.posix_driver import _TerminalOutput

    failures = []
    with io.TextIOWrapper(io.BytesIO(), encoding="utf-8") as stream:
        output = _TerminalOutput(stream, lambda: failures.append(True))
        output.write("你好")
        output.flush()
        assert stream.buffer.getvalue() == "你好".encode()
        stream.close()
        output.flush()
        output.write("after failure")
        output.flush()
        assert failures == [True]


@pytest.mark.parametrize("phase", ["running", "stopping", "after-run"])
def test_output_preserves_order_across_short_writes_and_backpressure(
    monkeypatch: pytest.MonkeyPatch, tmp_path, phase: str
) -> None:
    from chrys.app.tui.terminal import posix_driver

    path = tmp_path / "frames"
    writes = 0

    def write(fd: int, data: memoryview) -> int:
        nonlocal writes
        writes += 1
        if writes in (2, 3, 4):
            raise BlockingIOError
        return os.write(fd, data[:2])

    monkeypatch.setattr(posix_driver, "os", SimpleNamespace(write=write))
    readiness = iter([[], [], [1]])
    monkeypatch.setattr(posix_driver, "select", SimpleNamespace(select=lambda *_: ([], next(readiness), [])))
    with path.open("w", encoding="utf-8") as stream:
        stream.write("before")
        if phase == "after-run":
            monkeypatch.setattr(
                posix_driver, "sys", SimpleNamespace(stderr=stream, __stderr__=stream, platform=sys.platform)
            )
            posix_driver.write_after_run("你好")
        else:
            output = posix_driver._TerminalOutput(stream, lambda: pytest.fail("unexpected exit"))
            if phase == "stopping":
                output.stopping.set()
            output.write("你好")
            output.flush()
    assert writes == 6
    assert path.read_text(encoding="utf-8") == "before你好"


def test_shutdown_releases_a_stalled_nonblocking_write(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    from chrys.app.tui.terminal import posix_driver

    def would_block(*_: object) -> None:
        raise BlockingIOError

    failures = []
    with (tmp_path / "stalled").open("w", encoding="utf-8") as stream:
        output = posix_driver._TerminalOutput(stream, lambda: failures.append(True))
        monkeypatch.setattr(posix_driver, "os", SimpleNamespace(write=would_block))
        clock = iter([0.0, 5.0])
        monkeypatch.setattr(posix_driver, "monotonic", lambda: next(clock))
        monkeypatch.setattr(posix_driver, "select", SimpleNamespace(select=lambda *_: ([], [], [])))
        output.stopping.set()
        output.write("last frame")
        assert failures == [True]
