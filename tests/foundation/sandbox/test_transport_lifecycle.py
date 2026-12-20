# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""FD ownership on successful handoff and malformed transport frames."""

import contextlib
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

import pytest

from chrys.foundation.sandbox.process.runtime import wire
from tests.support.waiting import ENGINE_TURN_TIMEOUT

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX descriptor passing")


@pytest.mark.parametrize("targets", [(100,), (101, 100), (100, 101), (30, 31)])
def test_trampoline_preserves_each_target_fd(tmp_path: Path, targets: tuple[int, ...]) -> None:
    script = (
        f"TARGETS={targets!r}\n"
        r"""
import json, os
from chrys.foundation.sandbox.process.runtime.trampoline import _place_fds
pairs=[]
for i, target in enumerate(TARGETS):
    r,w=os.pipe(); os.write(w,bytes([65+i])); os.close(w); pairs.append([r,target])
_place_fds(pairs)
print(json.dumps([(os.read(target,1).decode(),os.get_inheritable(target)) for _,target in pairs]))
"""
    )
    child = subprocess.run(
        [sys.executable, "-c", script],
        env={**os.environ, "HOME": str(tmp_path), "USERPROFILE": str(tmp_path), "APPDATA": str(tmp_path)},
        capture_output=True,
        text=True,
        timeout=ENGINE_TURN_TIMEOUT,
        check=False,
    )
    assert child.returncode == 0, child.stderr
    assert json.loads(child.stdout) == [[chr(65 + i), True] for i in range(len(targets))]


@pytest.mark.parametrize("case", ["json", "body", "header", "large", "receipt", "valid"])
def test_received_fds_close_on_frame_error(case: str, monkeypatch: pytest.MonkeyPatch) -> None:
    reader, writer = socket.socketpair()
    read_fd, write_fd = os.pipe()
    received: list[int] = []
    original = socket.recv_fds

    def observe(sock: socket.socket, bufsize: int, maxfds: int, flags: int = 0):
        result = original(sock, bufsize, maxfds, flags)
        received.extend(result[1])
        return result

    monkeypatch.setattr(socket, "recv_fds", observe)
    payloads = {
        "json": wire.HEADER.pack(1) + b"{",
        "body": wire.HEADER.pack(4) + b"{}",
        "header": b"\x00",
        "large": wire.HEADER.pack(wire.MAX_MESSAGE + 1),
        "receipt": wire.HEADER.pack(2) + b"{}",
        "valid": wire.HEADER.pack(2) + b"{}",
    }
    try:
        socket.send_fds(writer, [payloads[case]], [read_fd])
        writer.shutdown(socket.SHUT_WR)
        if case == "valid":
            message, fds = wire.recv(reader)
            assert message == {} and fds == received and len(fds) == 1
            os.fstat(fds[0])
        else:
            if case == "receipt":
                reader.shutdown(socket.SHUT_WR)
            with pytest.raises((ConnectionError, json.JSONDecodeError)):
                wire.recv(reader, confirm_fds=case == "receipt")
            assert len(received) == 1
            for fd in received:
                with pytest.raises(OSError):
                    os.fstat(fd)
    finally:
        reader.close()
        writer.close()
        for fd in (read_fd, write_fd, *received):
            with contextlib.suppress(OSError):
                os.close(fd)


def test_truncated_ancillary_data_closes_delivered_fds(monkeypatch: pytest.MonkeyPatch) -> None:
    reader, writer = socket.socketpair()
    read_fd, write_fd = os.pipe()
    received: list[int] = []
    original = socket.recv_fds

    def observe(sock: socket.socket, bufsize: int, maxfds: int, flags: int = 0):
        result = original(sock, bufsize, maxfds, flags)
        received.extend(result[1])
        return result

    monkeypatch.setattr(socket, "recv_fds", observe)
    try:
        socket.send_fds(writer, [wire.HEADER.pack(2) + b"{}"], [read_fd] * (wire.MAX_FDS + 4))
        with pytest.raises(ConnectionError, match="descriptors"):
            wire.recv(reader)
        assert received
        for fd in received:
            with pytest.raises(OSError):
                os.fstat(fd)
    finally:
        reader.close()
        writer.close()
        for fd in (read_fd, write_fd, *received):
            with contextlib.suppress(OSError):
                os.close(fd)


@pytest.mark.parametrize("receipt", [wire.FD_RECEIPT, b"", b"?"])
def test_broker_keeps_helper_socket_open_until_receipt(monkeypatch: pytest.MonkeyPatch, receipt: bytes) -> None:
    from chrys.foundation.sandbox.process.runtime import broker, confine

    server = object.__new__(broker.Broker)
    client, control = socket.socketpair()
    endpoint, helper = socket.socketpair()
    with client, control, endpoint, helper:
        fd = endpoint.fileno()
        monkeypatch.setattr(server, "helper", lambda profile: endpoint.detach())
        original_recv = socket.socket.recv
        handoffs = []
        queries = []
        monkeypatch.setattr(server, "slot_pid", queries.append)

        def observe(sock: socket.socket, size: int, *args: int) -> bytes:
            if sock is control and size == 1:
                # The sender must still own the endpoint when the receiver adopts it.
                os.fstat(fd)
                reply, received = confine.recv(client, confirm_fds=receipt == wire.FD_RECEIPT)
                with socket.socket(fileno=received[0]) as adopted:
                    helper.sendall(b"x")
                    handoffs.append((reply, adopted.recv(1)))
                if receipt != wire.FD_RECEIPT:
                    client.sendall(receipt)
                if receipt:
                    confine.send(client, {"op": "slot_pid", "slot": 17})
                client.shutdown(socket.SHUT_WR)
            return original_recv(sock, size, *args)

        monkeypatch.setattr(socket.socket, "recv", observe)
        confine.send(client, {"op": "helper"})
        control.settimeout(ENGINE_TURN_TIMEOUT)
        server._serve_requests(control)
        assert control.gettimeout() == ENGINE_TURN_TIMEOUT
        assert handoffs == [({"ok": True}, b"x")]
        assert queries == ([17] if receipt == wire.FD_RECEIPT else [])
        with pytest.raises(OSError):
            os.fstat(fd)
