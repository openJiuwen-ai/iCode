# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The guarded proxy streams HTTP/1.1 correctly and reclaims its connections.

Each origin is a local listener; the proxy's TCP dial is rewritten to it, so
the suite never leaves the machine. Covered: chunked and ``100-continue``
uploads, interim responses, close-delimited and truncated responses,
request framing that could smuggle a second request, origin-form targets
and hop-by-hop fields, trying each resolved address, the IPv6 transition
ranges, streaming without holding a whole body, the idle limit on tunnels,
upstream waits and the in-sandbox bridge, :meth:`GuardedProxy.close`
ending open connections, also from the runtime's stop and restart, an
origin answering before the upload ends, and tunnels and the bridge moving
each direction on its own. Connection admission: the per-proxy and
process limits, a thread that cannot start, and ``accept`` running out of
descriptors.
"""

from __future__ import annotations

import ast
import asyncio
import contextlib
import errno
import inspect
import os
import shutil
import socket
import tempfile
import textwrap
import threading
import time
import types
from collections.abc import Callable, Iterator
from pathlib import Path

import jiuwenbox.supervisor.guarded_proxy as guarded_proxy
import jiuwenbox.supervisor.sandbox_daemon as sandbox_daemon
import pytest

from tests.support.waiting import wait_for, wait_until

_PUBLIC_HOST = "8.8.8.8"
_READ_SECONDS = 15.0
_IDLE_SECONDS = 0.5
_REAL_CREATE_CONNECTION = socket.create_connection

needs_unix_sockets = pytest.mark.skipif(
    not hasattr(socket, "AF_UNIX"),
    reason="the proxy listens on a filesystem socket",
)


class _Origin:
    """A local origin that serves each accepted connection with ``serve``."""

    def __init__(self, serve: Callable[[socket.socket], None], *, connections: int = 1) -> None:
        self._serve = serve
        self._connections = connections
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(4)
        self.port = int(self.listener.getsockname()[1])
        self.release = threading.Event()
        self.thread = threading.Thread(target=self._run, name="guarded-proxy-test-origin", daemon=True)
        self.thread.start()

    def _run(self) -> None:
        for _ in range(self._connections):
            try:
                conn, _address = self.listener.accept()
            except OSError:
                return
            with conn, contextlib.suppress(OSError):
                conn.settimeout(_READ_SECONDS)
                self._serve(conn)

    def close(self) -> None:
        self.release.set()
        self.listener.close()
        self.thread.join(5)


def _read_head(sock: socket.socket) -> tuple[bytes, bytes]:
    """One head and whatever followed it in the same reads."""
    data = bytearray()
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(65536)
        if not chunk:
            raise ConnectionError(f"closed inside a head: {bytes(data)!r}")
        data.extend(chunk)
    head, _separator, rest = bytes(data).partition(b"\r\n\r\n")
    return head + b"\r\n\r\n", rest


def _read_exact(sock: socket.socket, rest: bytes, count: int) -> bytes:
    data = bytearray(rest)
    while len(data) < count:
        chunk = sock.recv(65536)
        if not chunk:
            break
        data.extend(chunk)
    return bytes(data)


def _read_chunked_request(sock: socket.socket, rest: bytes) -> bytes:
    data = bytearray(rest)
    while not data.endswith(b"0\r\n\r\n"):
        chunk = sock.recv(65536)
        if not chunk:
            raise ConnectionError("closed inside a chunked body")
        data.extend(chunk)
    return bytes(data)


def _read_until_closed(sock: socket.socket, timeout: float = _READ_SECONDS) -> tuple[bytes, bool]:
    """Everything until the peer closes, and whether it closed before ``timeout``."""
    sock.settimeout(timeout)
    data = bytearray()
    try:
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                return bytes(data), True
            data.extend(chunk)
    except TimeoutError:
        return bytes(data), False
    except ConnectionResetError:
        return bytes(data), True


class _Proxy:
    """One proxy connection served by ``_handle_client`` on a thread."""

    def __init__(self) -> None:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        self.client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            self.client.connect(listener.getsockname())
            accepted, _address = listener.accept()
        finally:
            listener.close()
        self.client.settimeout(_READ_SECONDS)
        self.worker = threading.Thread(
            target=guarded_proxy._handle_client,
            args=(accepted,),
            name="guarded-proxy-protocol-test",
            daemon=True,
        )
        self.worker.start()

    def close(self) -> None:
        self.client.close()
        self.worker.join(5)


@pytest.fixture
def proxy() -> Iterator[_Proxy]:
    served = _Proxy()
    yield served
    served.close()


@pytest.fixture
def origins() -> Iterator[list[_Origin]]:
    started: list[_Origin] = []
    yield started
    for origin in started:
        origin.close()


def _start(origins: list[_Origin], serve: Callable[[socket.socket], None], **kwargs: int) -> _Origin:
    origin = _Origin(serve, **kwargs)
    origins.append(origin)
    return origin


def _dial_to(monkeypatch: pytest.MonkeyPatch, port: int) -> list[tuple[str, int]]:
    dialed: list[tuple[str, int]] = []

    def dial(address: tuple[str, int], *args: object, **kwargs: object) -> socket.socket:
        dialed.append(address)
        return _REAL_CREATE_CONNECTION(("127.0.0.1", port), *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(guarded_proxy.socket, "create_connection", dial)
    return dialed


def _respond(body: bytes, *, extra: bytes = b"") -> bytes:
    return b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(body)).encode("ascii") + b"\r\n" + extra + b"\r\n" + body


def _final_response(sock: socket.socket) -> tuple[bytes, bytes]:
    head, rest = _read_head(sock)
    length = 0
    for line in head.split(b"\r\n"):
        name, _separator, value = line.partition(b":")
        if name.strip().lower() == b"content-length":
            length = int(value.strip())
    return head, _read_exact(sock, rest, length)


def test_chunked_upload_ends_at_its_last_chunk(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    seen: list[bytes] = []

    def serve(conn: socket.socket) -> None:
        head, rest = _read_head(conn)
        seen.append(head + _read_chunked_request(conn, rest))
        conn.sendall(_respond(b"ok"))

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(
        f"POST http://{_PUBLIC_HOST}:{origin.port}/up HTTP/1.1\r\n".encode("ascii")
        + b"Host: ignored\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
    )

    head, body = _final_response(proxy.client)

    assert head.startswith(b"HTTP/1.1 200 "), head
    assert body == b"ok"
    assert seen and seen[0].endswith(b"\r\n\r\n5\r\nhello\r\n0\r\n\r\n")


def test_origin_receives_origin_form_without_hop_by_hop_fields(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    seen: list[bytes] = []

    def serve(conn: socket.socket) -> None:
        head, _rest = _read_head(conn)
        seen.append(head)
        # The origin's own ``Connection: close`` concerns only its connection.
        conn.sendall(_respond(b"ok", extra=b"Connection: close\r\n"))

    origin = _start(origins, serve, connections=2)
    _dial_to(monkeypatch, origin.port)
    authority = f"{_PUBLIC_HOST}:{origin.port}".encode("ascii")
    request = (
        b"GET http://" + authority + b"/path?q=1#fragment HTTP/1.1\r\n"
        b"Host: elsewhere.example\r\n"
        b"Proxy-Authorization: Basic c2VjcmV0\r\n"
        b"Connection: X-Secret\r\n"
        b"X-Secret: hidden\r\n"
        b"X-Kept: yes\r\n\r\n"
    )

    proxy.client.sendall(request)
    first_head, first_body = _final_response(proxy.client)
    proxy.client.sendall(request)
    _second_head, second_body = _final_response(proxy.client)

    assert first_body == second_body == b"ok"
    assert b"connection: close" not in first_head.lower()
    upstream = seen[0].split(b"\r\n")
    assert upstream[0] == b"GET /path?q=1 HTTP/1.1"
    fields = [line.lower() for line in upstream[1:] if line]
    assert b"host: " + authority.lower() in fields
    assert b"x-kept: yes" in fields
    assert b"connection: close" in fields
    assert not any(line.startswith((b"proxy-authorization", b"x-secret")) for line in fields)
    assert len(seen) == 2


def test_expect_continue_upload_waits_for_the_origin(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    def serve(conn: socket.socket) -> None:
        _head, rest = _read_head(conn)
        conn.sendall(b"HTTP/1.1 100 Continue\r\n\r\n")
        if _read_exact(conn, rest, 5) == b"hello":
            conn.sendall(_respond(b"stored"))

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(
        f"PUT http://{_PUBLIC_HOST}:{origin.port}/f HTTP/1.1\r\n".encode("ascii")
        + b"Host: x\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\n"
    )

    interim, rest = _read_head(proxy.client)
    assert interim.startswith(b"HTTP/1.1 100 "), interim
    assert rest == b""
    proxy.client.sendall(b"hello")
    head, body = _final_response(proxy.client)

    assert head.startswith(b"HTTP/1.1 200 "), head
    assert body == b"stored"


def test_interim_response_is_followed_by_the_final_one(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    def serve(conn: socket.socket) -> None:
        _read_head(conn)
        conn.sendall(b"HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\n" + _respond(b"final"))

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(f"GET http://{_PUBLIC_HOST}:{origin.port}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))

    data = bytearray()
    while not data.endswith(b"final"):
        chunk = proxy.client.recv(65536)
        if not chunk:
            break
        data.extend(chunk)
    interim, _separator, final = bytes(data).partition(b"\r\n\r\n")

    assert interim.startswith(b"HTTP/1.1 103 "), data
    assert b"rel=preload" in interim
    assert final.startswith(b"HTTP/1.1 200 "), data
    assert final.endswith(b"\r\n\r\nfinal")


def test_close_delimited_response_ends_when_the_origin_closes(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    def serve(conn: socket.socket) -> None:
        _read_head(conn)
        conn.sendall(b"HTTP/1.1 200 OK\r\n\r\nuntil-close")

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(f"GET http://{_PUBLIC_HOST}:{origin.port}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))

    started = time.monotonic()
    data, closed = _read_until_closed(proxy.client)
    elapsed = time.monotonic() - started

    assert closed, data
    assert data.endswith(b"\r\n\r\nuntil-close")
    assert b"connection: close" in data.lower()
    # Well under the ten-second handshake timeout a close-delimited body once waited for.
    assert elapsed < guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2


def test_truncated_response_closes_the_client_connection(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    def serve(conn: socket.socket) -> None:
        _read_head(conn)
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nonly-ten-b")

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(f"GET http://{_PUBLIC_HOST}:{origin.port}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))

    data, closed = _read_until_closed(proxy.client, timeout=guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2)

    assert closed, data
    assert data.endswith(b"\r\n\r\nonly-ten-b")


@pytest.mark.parametrize(
    "fields",
    [
        b"Content-Length: 5\r\nTransfer-Encoding: chunked\r\n",
        b"Content-Length: 5\r\nContent-Length: 6\r\n",
        b"Content-Length: 5, 6\r\n",
        b"Content-Length: +5\r\n",
        b"Transfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n",
        b"Transfer-Encoding: chunked, chunked\r\n",
        b"Transfer-Encoding: gzip\r\n",
        b"Transfer-Encoding:\r\n chunked\r\n",
        b"Transfer-Encoding : chunked\r\n",
        b"X-Bare\nTransfer-Encoding: chunked\r\n",
    ],
    ids=[
        "length-and-chunked",
        "two-lengths",
        "listed-lengths",
        "signed-length",
        "chunked-not-last-across-lines",
        "chunked-twice",
        "not-chunked",
        "folded",
        "space-before-colon",
        "bare-line-feed",
    ],
)
def test_ambiguous_request_framing_is_refused(
    fields: bytes,
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
) -> None:
    dialed = _dial_to(monkeypatch, 9)
    proxy.client.sendall(
        b"POST http://" + _PUBLIC_HOST.encode("ascii") + b"/ HTTP/1.1\r\nHost: x\r\n" + fields + b"\r\nhello"
    )

    data, closed = _read_until_closed(proxy.client)

    assert data.startswith(b"HTTP/1.1 400 "), data
    assert closed
    assert dialed == []


def test_origin_form_request_is_refused(monkeypatch: pytest.MonkeyPatch, proxy: _Proxy) -> None:
    dialed = _dial_to(monkeypatch, 9)
    proxy.client.sendall(b"GET /local HTTP/1.1\r\nHost: 8.8.8.8\r\n\r\n")

    data, closed = _read_until_closed(proxy.client)

    assert data.startswith(b"HTTP/1.1 400 "), data
    assert closed
    assert dialed == []


def test_each_resolved_address_is_tried_in_turn(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    def serve(conn: socket.socket) -> None:
        _read_head(conn)
        conn.sendall(_respond(b"second"))

    origin = _start(origins, serve)
    dialed: list[tuple[str, int]] = []

    def dial(address: tuple[str, int], *args: object, **kwargs: object) -> socket.socket:
        dialed.append(address)
        if address[0] == "8.8.8.8":
            raise ConnectionRefusedError("first address refuses")
        return _REAL_CREATE_CONNECTION(("127.0.0.1", origin.port), *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(guarded_proxy.socket, "create_connection", dial)
    monkeypatch.setattr(guarded_proxy, "_resolve", lambda host: ["8.8.8.8", "1.1.1.1"])
    proxy.client.sendall(f"GET http://pkg.example:{origin.port}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))

    head, body = _final_response(proxy.client)

    assert head.startswith(b"HTTP/1.1 200 "), head
    assert body == b"second"
    assert dialed == [("8.8.8.8", origin.port), ("1.1.1.1", origin.port)]


@pytest.mark.parametrize(
    "address",
    [
        "64:ff9b::a9fe:a9fe",
        "64:ff9b:1::a00:1",
        "2002:a9fe:a9fe::1",
        "2001:0:4136:e378:8000:63bf:3fff:fdd2",
        "::a9fe:a9fe",
        "192.88.99.1",
    ],
    ids=["nat64", "nat64-local", "6to4", "teredo", "ipv4-compatible", "6to4-relay"],
)
def test_ipv6_transition_addresses_are_blocked(address: str) -> None:
    assert guarded_proxy.address_is_blocked(address) is True
    assert guarded_proxy.host_is_blocked(address) is True


def test_mixed_dns_answer_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(guarded_proxy, "_resolve", lambda host: ["8.8.8.8", "64:ff9b::a9fe:a9fe"])

    assert guarded_proxy.dial_addresses("pkg.example") is None


def test_body_is_streamed_before_the_origin_finishes(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
) -> None:
    first = b"a" * guarded_proxy._RELAY_BYTES
    rest = b"b" * guarded_proxy._RELAY_BYTES

    def serve(conn: socket.socket) -> None:
        _read_head(conn)
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(first) + len(rest)).encode("ascii") + b"\r\n\r\n")
        conn.sendall(first)
        if origin.release.wait(_READ_SECONDS):
            conn.sendall(rest)

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(f"GET http://{_PUBLIC_HOST}:{origin.port}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))

    _head, early = _read_head(proxy.client)
    early = _read_exact(proxy.client, early, len(first))
    origin.release.set()
    body = _read_exact(proxy.client, early, len(first) + len(rest))

    assert early == first
    assert body == first + rest


async def test_idle_tunnel_is_reclaimed(monkeypatch: pytest.MonkeyPatch, origins: list[_Origin]) -> None:
    monkeypatch.setattr(guarded_proxy, "_IDLE_TIMEOUT_SECONDS", _IDLE_SECONDS)

    def serve(conn: socket.socket) -> None:
        origin.release.wait(_READ_SECONDS)

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    served = _Proxy()
    try:
        served.client.sendall(f"CONNECT {_PUBLIC_HOST}:{origin.port} HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))
        head, _rest = await asyncio.to_thread(_read_head, served.client)
        assert head.startswith(b"HTTP/1.1 200 "), head
        await wait_for(lambda: not served.worker.is_alive(), description="idle tunnel ended")
        _data, closed = await asyncio.to_thread(_read_until_closed, served.client)
    finally:
        served.close()

    assert closed


async def test_moving_tunnel_outlives_the_idle_limit(monkeypatch: pytest.MonkeyPatch, origins: list[_Origin]) -> None:
    monkeypatch.setattr(guarded_proxy, "_IDLE_TIMEOUT_SECONDS", _IDLE_SECONDS)

    def serve(conn: socket.socket) -> None:
        while chunk := conn.recv(65536):
            conn.sendall(chunk)

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    served = _Proxy()
    pieces = [f"piece-{index};".encode("ascii") for index in range(6)]

    def exchange() -> bytes:
        served.client.sendall(f"CONNECT {_PUBLIC_HOST}:{origin.port} HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))
        _head, rest = _read_head(served.client)
        echoed = bytearray(rest)
        for piece in pieces:
            # Paces the traffic so the whole exchange outlasts the idle limit.
            time.sleep(_IDLE_SECONDS / 2)
            served.client.sendall(piece)
            echoed.extend(_read_exact(served.client, b"", len(piece)))
        return bytes(echoed)

    try:
        started = time.monotonic()
        echoed = await asyncio.to_thread(exchange)
        elapsed = time.monotonic() - started
    finally:
        served.close()

    assert echoed == b"".join(pieces)
    assert elapsed > _IDLE_SECONDS * 2


def test_silent_origin_is_reclaimed(monkeypatch: pytest.MonkeyPatch, origins: list[_Origin], proxy: _Proxy) -> None:
    monkeypatch.setattr(guarded_proxy, "_IDLE_TIMEOUT_SECONDS", _IDLE_SECONDS)

    def serve(conn: socket.socket) -> None:
        _read_head(conn)
        origin.release.wait(_READ_SECONDS)

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    proxy.client.sendall(f"GET http://{_PUBLIC_HOST}:{origin.port}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))

    data, closed = _read_until_closed(proxy.client, timeout=guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2)

    assert data.startswith(b"HTTP/1.1 502 "), data
    assert closed


@pytest.fixture
def short_dir() -> Iterator[Path]:
    # Unix socket paths are short; pytest's tmp_path can exceed the limit on macOS.
    directory = Path(tempfile.mkdtemp(prefix="gpp"))
    yield directory
    shutil.rmtree(directory, ignore_errors=True)


def _open_tunnel(path: Path, port: int) -> socket.socket:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(_READ_SECONDS)
    client.connect(str(path))
    client.sendall(f"CONNECT {_PUBLIC_HOST}:{port} HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))
    head, _rest = _read_head(client)
    if not head.startswith(b"HTTP/1.1 200 "):
        client.close()
        raise AssertionError(head)
    return client


def _held_origin(origins: list[_Origin], *, connections: int = 1) -> _Origin:
    def serve(conn: socket.socket) -> None:
        origin.release.wait(_READ_SECONDS)

    origin = _start(origins, serve, connections=connections)
    return origin


@needs_unix_sockets
async def test_close_ends_open_connections(
    monkeypatch: pytest.MonkeyPatch,
    origins: list[_Origin],
    short_dir: Path,
) -> None:
    origin = _held_origin(origins)
    _dial_to(monkeypatch, origin.port)
    proxy = guarded_proxy.GuardedProxy()
    path = short_dir / "p.sock"
    proxy.serve(path)
    client: socket.socket | None = None
    try:
        client = await asyncio.to_thread(_open_tunnel, path, origin.port)
        proxy.close()
        _data, closed = await asyncio.to_thread(
            _read_until_closed, client, guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2
        )
    finally:
        proxy.close()
        if client is not None:
            client.close()

    assert closed
    assert not path.exists()


@needs_unix_sockets
@pytest.mark.skipif(not hasattr(os, "getuid"), reason="the sandbox runtime is POSIX-only")
async def test_runtime_stop_and_restart_close_the_previous_proxy(
    monkeypatch: pytest.MonkeyPatch,
    origins: list[_Origin],
    short_dir: Path,
) -> None:
    from jiuwenbox.server.runtime.process import ProcessRuntime

    origin = _held_origin(origins, connections=2)
    _dial_to(monkeypatch, origin.port)
    runtime = ProcessRuntime()
    runtime._control_dirs["sb-proxy"] = short_dir
    path = short_dir / "guarded-proxy.sock"
    clients: list[socket.socket] = []
    try:
        runtime._start_guarded_proxy("sb-proxy")
        clients.append(await asyncio.to_thread(_open_tunnel, path, origin.port))
        runtime._start_guarded_proxy("sb-proxy")
        _data, replaced_closed = await asyncio.to_thread(
            _read_until_closed, clients[0], guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2
        )
        clients.append(await asyncio.to_thread(_open_tunnel, path, origin.port))
        await runtime.stop("sb-proxy")
        _data, stopped_closed = await asyncio.to_thread(
            _read_until_closed, clients[1], guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2
        )
    finally:
        runtime._close_guarded_proxy("sb-proxy")
        for client in clients:
            client.close()

    assert replaced_closed
    assert stopped_closed
    assert "sb-proxy" not in runtime._guarded_proxies


@needs_unix_sockets
async def test_sandbox_bridge_reclaims_an_idle_connection(
    monkeypatch: pytest.MonkeyPatch,
    short_dir: Path,
) -> None:
    release = threading.Event()
    path = short_dir / "b.sock"
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(path))
    listener.listen(1)

    def hold() -> None:
        try:
            conn, _address = listener.accept()
        except OSError:
            return
        with conn:
            release.wait(_READ_SECONDS)

    holder = threading.Thread(target=hold, name="guarded-bridge-test-proxy", daemon=True)
    holder.start()
    monkeypatch.setattr(sandbox_daemon, "_GUARDED_PROXY_SOCKET", str(path))
    monkeypatch.setattr(sandbox_daemon, "_GUARDED_BRIDGE_IDLE_SECONDS", _IDLE_SECONDS)
    pair_listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    pair_listener.bind(("127.0.0.1", 0))
    pair_listener.listen(1)
    client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        client.connect(pair_listener.getsockname())
        accepted, _address = pair_listener.accept()
        pair_listener.close()
        worker = threading.Thread(
            target=sandbox_daemon._bridge_guarded_client,
            args=(accepted,),
            name="guarded-bridge-idle-test",
            daemon=True,
        )
        worker.start()
        await wait_for(lambda: not worker.is_alive(), description="idle bridge ended")
        _data, closed = await asyncio.to_thread(
            _read_until_closed, client, guarded_proxy._HANDSHAKE_TIMEOUT_SECONDS / 2
        )
    finally:
        release.set()
        client.close()
        pair_listener.close()
        listener.close()
        holder.join(5)

    assert closed


def _send_quietly(sock: socket.socket, data: bytes) -> None:
    with contextlib.suppress(OSError):
        sock.sendall(data)


@pytest.mark.parametrize(
    ("sent", "origin_reads"),
    [
        pytest.param(1024, 0, id="client-pauses-mid-body"),
        pytest.param(4 * 1024 * 1024, 65536, id="origin-stops-reading"),
    ],
)
def test_origin_answer_during_the_upload_reaches_the_client(
    monkeypatch: pytest.MonkeyPatch,
    proxy: _Proxy,
    origins: list[_Origin],
    sent: int,
    origin_reads: int,
) -> None:
    # Short enough that a proxy still waiting on the upload answers 502 well before the client gives up.
    monkeypatch.setattr(guarded_proxy, "_IDLE_TIMEOUT_SECONDS", 3.0)

    def serve(conn: socket.socket) -> None:
        _head, rest = _read_head(conn)
        _read_exact(conn, rest, origin_reads)
        conn.sendall(b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbig")
        origin.release.wait(_READ_SECONDS)

    origin = _start(origins, serve)
    _dial_to(monkeypatch, origin.port)
    request = (
        f"PUT http://{_PUBLIC_HOST}:{origin.port}/f HTTP/1.1\r\n".encode("ascii")
        + f"Host: x\r\nContent-Length: {sent * 2}\r\n\r\n".encode("ascii")
        + b"x" * sent
    )
    sender = threading.Thread(target=_send_quietly, args=(proxy.client, request), daemon=True)
    sender.start()
    try:
        head, body = _final_response(proxy.client)
        _rest, closed = _read_until_closed(proxy.client)
        # The proxy keeps reading the rest of the body, so the client finishes sending it.
        sender.join(_READ_SECONDS)
        drained = not sender.is_alive()
    finally:
        proxy.client.close()
        sender.join(5)

    assert head.startswith(b"HTTP/1.1 413 "), head
    assert body == b"big"
    assert closed
    assert drained


class _FloodingPeer:
    """Sends far more than any socket buffer holds while it waits for five bytes the other way."""

    _CHUNK = b"y" * 65536
    _CHUNKS = 512

    def __init__(self) -> None:
        self.sent_chunks = 0
        self.arrived = threading.Event()
        self.received: list[bytes] = []
        self.release = threading.Event()

    def serve(self, conn: socket.socket) -> None:
        flood = threading.Thread(target=self._flood, args=(conn,), daemon=True)
        flood.start()
        self.received.append(_read_exact(conn, b"", 5))
        self.arrived.set()
        self.release.wait(_READ_SECONDS)
        # Unlike close(), shutdown wakes the flood thread blocked in its send.
        with contextlib.suppress(OSError):
            conn.shutdown(socket.SHUT_RDWR)
        flood.join(5)

    def _flood(self, conn: socket.socket) -> None:
        with contextlib.suppress(OSError):
            for _ in range(self._CHUNKS):
                conn.sendall(self._CHUNK)
                self.sent_chunks += 1

    async def stalled(self) -> None:
        """Return once the flood stopped moving: every buffer towards the silent client is full."""
        while True:
            seen = self.sent_chunks
            if not await wait_until(lambda seen=seen: self.sent_chunks != seen, timeout=0.5):
                return


async def test_a_tunnel_keeps_uploading_while_its_client_is_not_reading(
    monkeypatch: pytest.MonkeyPatch,
    origins: list[_Origin],
) -> None:
    peer = _FloodingPeer()
    origin = _start(origins, peer.serve)
    _dial_to(monkeypatch, origin.port)
    served = _Proxy()
    try:
        served.client.sendall(f"CONNECT {_PUBLIC_HOST}:{origin.port} HTTP/1.1\r\nHost: x\r\n\r\n".encode("ascii"))
        head, _rest = await asyncio.to_thread(_read_head, served.client)
        assert head.startswith(b"HTTP/1.1 200 "), head
        await peer.stalled()
        served.client.sendall(b"hello")
        await wait_for(peer.arrived.is_set, description="the upload passed the stalled download")
    finally:
        peer.release.set()
        served.close()

    assert peer.sent_chunks < _FloodingPeer._CHUNKS
    assert peer.received == [b"hello"]


@needs_unix_sockets
async def test_the_sandbox_bridge_keeps_uploading_while_its_client_is_not_reading(
    monkeypatch: pytest.MonkeyPatch,
    short_dir: Path,
) -> None:
    flooding = _FloodingPeer()
    path = short_dir / "f.sock"
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(path))
    listener.listen(1)

    def accept() -> None:
        try:
            conn, _address = listener.accept()
        except OSError:
            return
        with conn, contextlib.suppress(OSError):
            conn.settimeout(_READ_SECONDS)
            flooding.serve(conn)

    peer = threading.Thread(target=accept, name="guarded-bridge-test-flood", daemon=True)
    peer.start()
    monkeypatch.setattr(sandbox_daemon, "_GUARDED_PROXY_SOCKET", str(path))
    pair_listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    pair_listener.bind(("127.0.0.1", 0))
    pair_listener.listen(1)
    client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    worker: threading.Thread | None = None
    try:
        client.connect(pair_listener.getsockname())
        accepted, _address = pair_listener.accept()
        worker = threading.Thread(
            target=sandbox_daemon._bridge_guarded_client,
            args=(accepted,),
            name="guarded-bridge-flood-test",
            daemon=True,
        )
        worker.start()
        await flooding.stalled()
        client.sendall(b"hello")
        await wait_for(flooding.arrived.is_set, description="the upload passed the stalled download")
    finally:
        flooding.release.set()
        client.close()
        pair_listener.close()
        listener.close()
        peer.join(5)
        if worker is not None:
            worker.join(5)

    assert flooding.sent_chunks < _FloodingPeer._CHUNKS
    assert flooding.received == [b"hello"]


def _function_ast(function: Callable[..., object]) -> str:
    return ast.dump(ast.parse(textwrap.dedent(inspect.getsource(function))))


def test_the_bridge_relays_with_the_proxy_tunnel_code() -> None:
    """The in-sandbox daemon imports nothing from the package, so it carries its own copy."""
    assert _function_ast(sandbox_daemon._tunnel) == _function_ast(guarded_proxy._tunnel)
    assert _function_ast(sandbox_daemon._shut_write) == _function_ast(guarded_proxy._shut_write)
    assert sandbox_daemon._RELAY_BYTES == guarded_proxy._RELAY_BYTES


_ORIGIN_FORM = b"GET / HTTP/1.1\r\nHost: x\r\n\r\n"


def _connect(path: Path) -> socket.socket:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(_READ_SECONDS)
    client.connect(str(path))
    return client


def _answer_to(client: socket.socket, request: bytes | None) -> bytes:
    """What the proxy sends before closing, after ``request`` if one is given."""
    if request is not None:
        client.sendall(request)
    data, closed = _read_until_closed(client)
    assert closed
    return data


@needs_unix_sockets
async def test_connections_over_the_proxy_limit_get_503_and_a_freed_slot_is_reused(
    monkeypatch: pytest.MonkeyPatch,
    short_dir: Path,
) -> None:
    monkeypatch.setattr(guarded_proxy, "_MAX_CONNECTIONS", 2)
    proxy = guarded_proxy.GuardedProxy()
    path = short_dir / "p.sock"
    proxy.serve(path)
    held: list[socket.socket] = []
    try:
        held = [await asyncio.to_thread(_connect, path) for _ in range(2)]
        await wait_for(lambda: proxy._slots.active == 2, description="both connections admitted")
        over = await asyncio.to_thread(_connect, path)
        with over:
            refused = await asyncio.to_thread(_answer_to, over, None)
        assert refused.startswith(b"HTTP/1.1 503 "), refused

        held.pop().close()
        await wait_for(lambda: proxy._slots.active == 1, description="the closed connection freed its slot")
        again = await asyncio.to_thread(_connect, path)
        with again:
            served = await asyncio.to_thread(_answer_to, again, _ORIGIN_FORM)
        assert served.startswith(b"HTTP/1.1 400 "), served
    finally:
        for client in held:
            client.close()
        proxy.close()
    await wait_for(lambda: proxy._slots.active == 0, description="every connection thread finished")


@needs_unix_sockets
async def test_the_process_limit_covers_every_proxy(
    monkeypatch: pytest.MonkeyPatch,
    short_dir: Path,
) -> None:
    slots = guarded_proxy._Slots(1)
    monkeypatch.setattr(guarded_proxy, "_process_slots", slots)
    first = guarded_proxy.GuardedProxy()
    second = guarded_proxy.GuardedProxy()
    first.serve(short_dir / "a.sock")
    second.serve(short_dir / "b.sock")
    held: socket.socket | None = None
    try:
        held = await asyncio.to_thread(_connect, short_dir / "a.sock")
        await wait_for(lambda: slots.active == 1, description="the first proxy admitted its connection")
        other = await asyncio.to_thread(_connect, short_dir / "b.sock")
        with other:
            refused = await asyncio.to_thread(_answer_to, other, None)
        assert refused.startswith(b"HTTP/1.1 503 "), refused
        assert second._slots.active == 0
    finally:
        if held is not None:
            held.close()
        first.close()
        second.close()
    await wait_for(lambda: slots.active == 0, description="every connection thread finished")


@needs_unix_sockets
async def test_a_connection_thread_that_cannot_start_is_refused_and_accepting_goes_on(
    monkeypatch: pytest.MonkeyPatch,
    short_dir: Path,
) -> None:
    failures: list[str] = []

    class _FailsOnce(threading.Thread):
        def start(self) -> None:
            if self.name == "jiuwenbox-guarded-proxy-conn" and not failures:
                failures.append(self.name)
                raise RuntimeError("can't start new thread")
            super().start()

    shadow = types.ModuleType("threading")
    shadow.__dict__.update(vars(threading))
    shadow.Thread = _FailsOnce  # type: ignore[attr-defined]
    monkeypatch.setattr(guarded_proxy, "threading", shadow)
    proxy = guarded_proxy.GuardedProxy()
    path = short_dir / "p.sock"
    proxy.serve(path)
    try:
        first = await asyncio.to_thread(_connect, path)
        with first:
            refused = await asyncio.to_thread(_answer_to, first, None)
        assert refused.startswith(b"HTTP/1.1 503 "), refused
        assert failures == ["jiuwenbox-guarded-proxy-conn"]
        assert proxy._slots.active == 0
        second = await asyncio.to_thread(_connect, path)
        with second:
            served = await asyncio.to_thread(_answer_to, second, _ORIGIN_FORM)
        assert served.startswith(b"HTTP/1.1 400 "), served
    finally:
        proxy.close()


class _FailingListener:
    """Fails ``accept`` for lack of descriptors once, hands over ``client``, then is closed."""

    def __init__(self, proxy: guarded_proxy.GuardedProxy, client: socket.socket) -> None:
        self._proxy = proxy
        self._client = client
        self.calls = 0

    def accept(self) -> tuple[socket.socket, object]:
        self.calls += 1
        if self.calls == 1:
            raise OSError(errno.EMFILE, "Too many open files")
        if self.calls == 2:
            return self._client, None
        self._proxy._listener = None
        raise OSError(errno.EBADF, "Bad file descriptor")


@needs_unix_sockets
async def test_accept_keeps_going_after_running_out_of_descriptors(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(guarded_proxy, "_ACCEPT_BACKOFF_SECONDS", 0.0)
    proxy = guarded_proxy.GuardedProxy()
    served_end, client = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    listener = _FailingListener(proxy, served_end)
    proxy._listener = listener  # type: ignore[assignment]
    with client:
        client.settimeout(_READ_SECONDS)
        await asyncio.to_thread(proxy._accept, listener)  # type: ignore[arg-type]
        served = await asyncio.to_thread(_answer_to, client, _ORIGIN_FORM)

    assert listener.calls == 3
    assert served.startswith(b"HTTP/1.1 400 "), served


class _ScriptedListener:
    """Plays ``script`` to ``accept``: an ``OSError`` is raised, anything else is accepted."""

    def __init__(self, script: list[object]) -> None:
        self._script = list(script)
        self.calls = 0
        self.closed = False

    def accept(self) -> tuple[object, object]:
        self.calls += 1
        step = self._script.pop(0)
        if isinstance(step, OSError):
            raise step
        return step, None

    def close(self) -> None:
        self.closed = True


class _Client:
    def __init__(self, name: str) -> None:
        self.name = name
        self.closed = False

    def close(self) -> None:
        self.closed = True


def _record_bridges(
    monkeypatch: pytest.MonkeyPatch, *, failing_starts: int = 0
) -> tuple[list[object], list[threading.Thread]]:
    """Bridge into a list on threads the test can join; the first ``failing_starts`` bridge threads cannot start."""
    bridged: list[object] = []
    started: list[threading.Thread] = []
    failures = [failing_starts]

    class _Thread(threading.Thread):
        def start(self) -> None:
            if self.name == "jiuwenbox-guarded-forward" and failures[0]:
                failures[0] -= 1
                raise RuntimeError("can't start new thread")
            super().start()
            started.append(self)

    shadow = types.ModuleType("threading")
    shadow.__dict__.update(vars(threading), Thread=_Thread)
    monkeypatch.setattr(sandbox_daemon, "threading", shadow)
    monkeypatch.setattr(sandbox_daemon, "_bridge_guarded_client", bridged.append)
    monkeypatch.setattr(sandbox_daemon, "_GUARDED_FORWARD_BACKOFF_SECONDS", 0.0)
    return bridged, started


def _join(threads: list[threading.Thread]) -> None:
    for thread in threads:
        thread.join(_READ_SECONDS)
        assert not thread.is_alive()


def test_the_sandbox_forwarder_keeps_accepting_after_transient_failures(monkeypatch: pytest.MonkeyPatch) -> None:
    bridged, started = _record_bridges(monkeypatch)
    first, second = _Client("first"), _Client("second")
    listener = _ScriptedListener(
        [
            OSError(errno.EMFILE, "Too many open files"),
            first,
            OSError(errno.ECONNABORTED, "Software caused connection abort"),
            OSError(errno.ENOBUFS, "No buffer space available"),
            second,
            OSError(errno.EBADF, "Bad file descriptor"),
        ]
    )
    sandbox_daemon._accept_guarded_clients(listener)  # type: ignore[arg-type]
    _join(started)
    assert listener.calls == 6
    assert bridged == [first, second]
    assert not first.closed and not second.closed


def test_a_bridge_thread_that_cannot_start_closes_its_client_and_accepting_goes_on(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bridged, started = _record_bridges(monkeypatch, failing_starts=1)
    refused, served = _Client("refused"), _Client("served")
    listener = _ScriptedListener([refused, served, OSError(errno.EBADF, "Bad file descriptor")])
    sandbox_daemon._accept_guarded_clients(listener)  # type: ignore[arg-type]
    _join(started)
    assert listener.calls == 3
    assert refused.closed
    assert bridged == [served]
    assert not served.closed


class _StopForwarding(Exception):
    pass


def test_a_listener_that_stops_accepting_is_listened_on_again(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sandbox_daemon, "_GUARDED_FORWARD_BACKOFF_SECONDS", 0.0)
    broken = _ScriptedListener([])
    replacement = _ScriptedListener([])
    listens: list[str] = []
    served: list[_ScriptedListener] = []

    def listen() -> _ScriptedListener:
        listens.append("listen")
        if len(listens) == 1:
            raise OSError(errno.EADDRINUSE, "Address already in use")
        return replacement

    def accept(listener: _ScriptedListener) -> None:
        served.append(listener)
        if listener is replacement:
            raise _StopForwarding

    monkeypatch.setattr(sandbox_daemon, "_listen_guarded_forwarder", listen)
    monkeypatch.setattr(sandbox_daemon, "_accept_guarded_clients", accept)
    with pytest.raises(_StopForwarding):
        sandbox_daemon._run_guarded_forwarder(broken)  # type: ignore[arg-type]
    assert served == [broken, replacement]
    assert broken.closed
    assert not replacement.closed
    assert listens == ["listen", "listen"]
