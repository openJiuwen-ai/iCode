# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One isolated native clipboard write, authorized by a complete stdin payload."""

from __future__ import annotations

import json
import sys
import time

from chrys.foundation.platform import _clipboard_copy_windows, _ClipboardBusyError

# One JSON line, then single-byte decisions. Only a contended open needs
# another round trip, always before taking the lock or clearing the clipboard.
# The older worker announced b"R" and waited for EOF before writing.
# Reject mixed installations before either side waits on the other.
READY = b"2"
BUSY = b"B"
RETRY = b"Y"
COPIED = b"D"
BUSY_EXIT = 2
OPEN_RETRY_SECONDS = 1.25


def _send(status: bytes) -> None:
    sys.stdout.buffer.write(status)
    sys.stdout.buffer.flush()


def main() -> int:
    """Never mutate the clipboard on a partial request or after a denied retry."""
    try:
        _send(READY)
        request = sys.stdin.buffer.readline()
        if not request.endswith(b"\n"):
            return 1
        text = json.loads(request.decode("utf-8"))
        if not isinstance(text, str):
            return 1
        deadline = time.monotonic() + OPEN_RETRY_SECONDS

        def retry_open() -> bool:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(0.02, remaining))
            if time.monotonic() >= deadline:
                return False
            _send(BUSY)
            # The parent can be descheduled while deciding whether this
            # request is still current. A late reply cannot renew the budget.
            return sys.stdin.buffer.read(1) == RETRY and time.monotonic() < deadline

        _clipboard_copy_windows(text, retry_open=retry_open)
        _send(COPIED)
    except _ClipboardBusyError:
        return BUSY_EXIT
    except Exception:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
