# Copyright (c) 2021 Will McGugan
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
# Contains code adapted from Textual (MIT License; see NOTICE).

"""Handle a lost PTY in Textual 8.2.7's native Linux/macOS driver."""

from __future__ import annotations

import codecs
import errno
import io
import logging
import os
import select
import sys
from collections.abc import Callable
from contextlib import suppress
from threading import Event
from time import monotonic
from typing import TextIO

from textual._parser import ParseError
from textual._xterm_parser import XTermParser

logger = logging.getLogger(__name__)
_SHUTDOWN_WRITE_GRACE = 0.5


def _write(stream: TextIO, text: str, stopping: Event | None = None) -> int:
    # Leave custom and in-memory streams in charge of their own encoding and writes.
    # On the native stream a failed buffered write would be retried at interpreter
    # shutdown, turning a clean exit into status 120. Never close or replace fd 2.
    if type(stream) is not io.TextIOWrapper or not (
        type(stream.buffer) is io.FileIO
        or (type(stream.buffer) is io.BufferedWriter and type(stream.buffer.raw) is io.FileIO)
    ):
        return stream.write(text)
    fd = stream.fileno()
    data = memoryview(text.encode(stream.encoding, stream.errors or "strict"))
    deadline = None
    while True:
        try:
            # Keep buffered diagnostics ahead of the first frame or the reset sequence.
            stream.flush()
            while data:
                written = os.write(fd, data)
                if not written:
                    raise OSError(errno.EIO, "Terminal write made no progress")
                data = data[written:]
            return len(text)
        except BlockingIOError:
            # Keep normal backpressure. During suspend or shutdown allow a
            # transient stall to clear so the terminal still gets its reset.
            timeout = 0.1
            if stopping is None or stopping.is_set():
                now = monotonic()
                if deadline is None:
                    deadline = now + _SHUTDOWN_WRITE_GRACE
                if now >= deadline:
                    raise
                timeout = min(timeout, deadline - now)
            select.select([], [fd], [], timeout)


def write_after_run(text: str) -> None:
    """The PTY can disappear even between closing the driver and resetting the terminal."""
    if sys.stderr is None:
        return
    with suppress(OSError, ValueError):
        if sys.platform != "win32" and sys.stderr is sys.__stderr__:
            _write(sys.stderr, text)
        else:
            sys.stderr.write(text)
        sys.stderr.flush()


class _TerminalOutput:
    """Keep Textual's bounded queue draining after a write or flush failure."""

    def __init__(self, stream: TextIO, on_error: Callable[[], None]) -> None:
        self.stream = stream
        self._on_error = on_error
        self.failed = False
        self.stopping = Event()

    def write(self, text: str) -> int:
        if not self.failed:
            try:
                return _write(self.stream, text, self.stopping)
            except OSError, ValueError:
                self._fail()
        return len(text)

    def flush(self) -> None:
        if not self.failed:
            try:
                self.stream.flush()
            except OSError, ValueError:
                self._fail()

    def fileno(self) -> int:
        return self.stream.fileno()

    def _fail(self) -> None:
        self.failed = True
        self._on_error()
        logger.debug("Terminal output failed", exc_info=True)


if sys.platform != "win32":
    from textual.drivers.linux_driver import LinuxDriver

    class PosixDriver(LinuxDriver):
        """Use the normal app shutdown for either half of a terminal hangup."""

        _starting = False

        def _writer_alive(self) -> bool:
            return self._writer_thread is not None and self._writer_thread.is_alive()

        def _in_background(self) -> bool:
            try:
                return os.tcgetpgrp(self.fileno) != os.getpgrp()
            except OSError:  # No controlling terminal or a lost PTY.
                return False

        def start_application_mode(self) -> None:
            self._resume_pending = self._suspend_pending = False
            self._starting = True
            try:
                # Textual uses only write, flush and fileno on this borrowed stream.
                if isinstance(self._file, _TerminalOutput):
                    self._file.stopping.clear()
                elif self._file is not None:
                    self._file = _TerminalOutput(self._file, self._request_exit)
                retried_in_foreground = False
                while True:
                    super().start_application_mode()
                    if self._writer_alive() or not self._resume_pending or retried_in_foreground:
                        break
                    # Each bg can stop tcsetattr again until fg. Require a fresh
                    # SIGCONT each time and allow just one foreground retry.
                    self._resume_pending = False
                    retried_in_foreground = not self._in_background()
            finally:
                self._starting = False

            if self._suspend_pending or not self._writer_alive():
                self._loop.call_soon_threadsafe(self._check_startup)

        def _check_startup(self) -> None:
            if not self._writer_alive():
                self._exit_if_running()
            elif self._suspend_pending:
                self._sigtstp_application()

        def write(self, data: str) -> None:
            if self._writer_alive():
                super().write(data)

        def stop_application_mode(self) -> None:
            if isinstance(self._file, _TerminalOutput):
                self._file.stopping.set()
            super().stop_application_mode()

        def _sigtstp_application(self, *args: object) -> None:
            if self._starting:
                # Suspending a partial startup would stop the new writer before
                # SIGCONT can distinguish it from a failed foreground check.
                self._suspend_pending = True
            elif self._app.is_running and self._app.return_code is None:
                # A direct stop also consumes any request awaiting _check_startup.
                self._suspend_pending = False
                super()._sigtstp_application(*args)

        def _sigcont_application(self, *args: object) -> None:
            # Unsolicited SIGCONT (including during shutdown) would start a second
            # reader/writer pair and overwrite the cooked terminal attributes.
            if not self._app.is_running or self._app.return_code is not None:
                return
            if self._starting:
                # Never re-enter Textual while it is setting up terminal state and threads.
                self._resume_pending = True
            elif self._must_signal_resume:
                super()._sigcont_application(*args)

        def close(self) -> None:
            if self._writer_alive():
                super().close()
            # Textual prints exit messages directly to stderr after closing the driver.
            output = self._file
            if isinstance(output, _TerminalOutput) and output.failed and self._app.error_console.file is output.stream:
                self._app.error_console.quiet = True

        def _request_exit(self) -> None:
            # Either I/O thread can notice first. Never wait for the loop here:
            # it may be blocked in WriterThread.write(), stop() or disable_input().
            if isinstance(self._file, _TerminalOutput):
                self._file.stopping.set()
            with suppress(RuntimeError):  # The event loop may already be closed.
                self._loop.call_soon_threadsafe(self._exit_if_running)

        def _exit_if_running(self) -> None:
            if self._app.is_running and self._app.return_code is None:
                self._app.exit()

        def run_input_thread(self) -> None:
            """Stop on raw EOF. An incomplete UTF-8 character also decodes to an empty string."""
            parser = XTermParser(self._debug)
            decode = codecs.getincrementaldecoder("utf-8")(errors="replace").decode
            pipe_eof = False
            try:
                while not self.exit_event.is_set():
                    try:
                        ready, _, _ = select.select([self.fileno], [], [], 0.1)
                        data = os.read(self.fileno, 4096) if ready else None
                    except BlockingIOError:
                        data = None
                    except OSError as error:
                        if not self.input_tty or error.errno not in (errno.EIO, errno.EBADF, errno.ENXIO):
                            raise
                        data = b""
                    if data == b"":
                        if self.input_tty:
                            self._request_exit()
                        else:
                            pipe_eof = True
                            if tail := decode(b"", final=True):
                                for event in parser.feed(tail):
                                    self.process_message(event)
                        return
                    if data and (text := decode(data)):
                        for event in parser.feed(text):
                            self.process_message(event)
                    for event in parser.tick():
                        self.process_message(event)
            finally:
                with suppress(EOFError, ParseError):
                    for event in parser.feed(""):
                        # A final ESC in piped input is a key, not a hangup.
                        if pipe_eof:
                            self.process_message(event)
