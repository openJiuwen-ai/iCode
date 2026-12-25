# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Minimal client-side RFC6455 WebSocket implementation for CDP (stdlib only).

Implements masked client text/control frames out, unmasked server frames in, ping/pong keepalive,
and the close handshake. Oversized frames (>32 MiB) are drained cleanly without dropping the socket
and surfaced as a non-fatal :class:`FrameTooLarge` carrying the JSON-RPC ``id`` when recoverable.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import ipaddress
import os
import re
import struct
from urllib.parse import urlsplit

from ..protocol import BrowserError

OP_CONTINUATION = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_MESSAGE_BYTES = 32 * 1024 * 1024
_ID_HEAD_RE = re.compile(rb'^\s*\{\s*(?:"sessionId"\s*:\s*"[^"]*"\s*,\s*)?"id"\s*:\s*(\d+)')
_DRAIN_CHUNK = 65536


class CDPConnectionClosed(BrowserError):
    """Raised when the underlying CDP WebSocket connection has closed."""

    def __init__(self, message: str = "CDP connection closed.") -> None:
        super().__init__("unavailable", message)


class FrameTooLarge(BrowserError):
    """Non-fatal signal that one WebSocket message exceeded :data:`MAX_MESSAGE_BYTES`."""

    def __init__(self, *, request_id: int | None, size: int) -> None:
        self.request_id = request_id
        self.size = size
        super().__init__("unavailable", f"CDP response exceeded the 32 MiB limit ({size} bytes).")


def _xor_mask(payload: bytes, mask_key: bytes) -> bytes:
    n = len(payload)
    if n == 0:
        return b""
    repeated = (mask_key * ((n + 3) // 4))[:n]
    return (int.from_bytes(payload, "big") ^ int.from_bytes(repeated, "big")).to_bytes(n, "big")


def _extract_request_id(head: bytes) -> int | None:
    match = _ID_HEAD_RE.match(head)
    if match is None:
        return None
    try:
        return int(match.group(1))
    except ValueError:
        return None


def _is_loopback_host(host: str) -> bool:
    cleaned = host.strip().lower().strip("[]").split("%", 1)[0]
    if cleaned == "localhost":
        return True
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def _parse_ws_url(url: str) -> tuple[str, int, str]:
    try:
        parts = urlsplit(url)
        raw_port = parts.port
    except ValueError as exc:
        raise BrowserError("unavailable", f"Invalid WebSocket URL {url!r}: {exc}") from exc
    if parts.scheme != "ws":
        raise BrowserError("unavailable", f"Only ws:// loopback endpoints are supported: {url}")
    host = parts.hostname
    if not host or not _is_loopback_host(host):
        raise BrowserError("unavailable", f"Only ws:// loopback endpoints are supported: {url}")
    port = raw_port if raw_port is not None else 80
    path = parts.path or "/"
    if parts.query:
        path = f"{path}?{parts.query}"
    return host, port, path


def _handshake_request(host: str, port: int, path: str, key: str) -> bytes:
    """Build the HTTP Upgrade request without an ``Origin`` header."""
    host_header = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    lines = [
        f"GET {path} HTTP/1.1",
        f"Host: {host_header}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    return ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")


def _expected_accept(key: str) -> str:
    digest = hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def _encode_frame(opcode: int, payload: bytes, *, fin: bool = True, mask: bool = True) -> bytes:
    length = len(payload)
    header = bytearray()
    header.append((0x80 if fin else 0x00) | (opcode & 0x0F))
    mask_bit = 0x80 if mask else 0x00
    if length < 126:
        header.append(mask_bit | length)
    elif length < (1 << 16):
        header.append(mask_bit | 126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(mask_bit | 127)
        header.extend(struct.pack("!Q", length))
    if not mask:
        return bytes(header) + payload
    mask_key = os.urandom(4)
    return bytes(header) + mask_key + _xor_mask(payload, mask_key)


async def _abort(writer: asyncio.StreamWriter) -> None:
    try:
        writer.close()
        await asyncio.wait_for(writer.wait_closed(), timeout=2.0)
    except Exception:  # noqa: BLE001 — teardown must abort cleanly
        transport = getattr(writer, "transport", None)
        if transport is not None:
            with contextlib.suppress(Exception):
                transport.abort()


async def _read_http_response(reader: asyncio.StreamReader) -> tuple[int, dict[str, str]]:
    status_line = await reader.readline()
    if not status_line:
        raise BrowserError("unavailable", "CDP handshake failed: connection closed before response.")
    parts = status_line.decode("latin-1", "replace").rstrip("\r\n").split(" ", 2)
    if len(parts) < 2:
        raise BrowserError("unavailable", f"CDP handshake failed: invalid status line {status_line!r}.")
    try:
        status = int(parts[1])
    except ValueError as exc:
        raise BrowserError("unavailable", f"CDP handshake failed: invalid status code {parts[1]!r}.") from exc
    headers: dict[str, str] = {}
    while True:
        line = await reader.readline()
        if not line:
            raise BrowserError("unavailable", "CDP handshake failed: incomplete headers.")
        if line in (b"\r\n", b"\n"):
            break
        text = line.decode("latin-1", "replace").rstrip("\r\n")
        if ":" in text:
            name, value = text.split(":", 1)
            headers[name.strip().lower()] = value.strip()
    return status, headers


class WSClient:
    """A connected, RFC6455-framed WebSocket to a local CDP endpoint."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        *,
        open_timeout: float = 10.0,
    ) -> None:
        self._reader = reader
        self._writer = writer
        self._open_timeout = open_timeout
        self._closed = False
        self._write_lock = asyncio.Lock()
        self.pong_event = asyncio.Event()

    @classmethod
    async def connect(cls, url: str, *, open_timeout: float = 10.0) -> WSClient:
        host, port, path = _parse_ws_url(url)
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), open_timeout)
        except (OSError, TimeoutError) as exc:
            raise BrowserError("unavailable", f"Could not connect to CDP endpoint {url}: {exc}") from exc

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        try:
            writer.write(_handshake_request(host, port, path, key))
            await asyncio.wait_for(writer.drain(), open_timeout)
            status, headers = await asyncio.wait_for(_read_http_response(reader), open_timeout)
        except TimeoutError as exc:
            await _abort(writer)
            raise BrowserError("unavailable", f"CDP WebSocket handshake timed out for {url}.") from exc
        except BrowserError:
            await _abort(writer)
            raise
        except (OSError, asyncio.LimitOverrunError, ValueError) as exc:
            await _abort(writer)
            raise BrowserError("unavailable", f"CDP WebSocket handshake failed: {exc}") from exc
        except BaseException:
            await _abort(writer)
            raise

        if status != 101:
            await _abort(writer)
            raise BrowserError("unavailable", f"CDP WebSocket handshake failed with HTTP {status}.")
        if headers.get("sec-websocket-accept", "").strip() != _expected_accept(key):
            await _abort(writer)
            raise BrowserError("unavailable", "CDP WebSocket handshake failed: Sec-WebSocket-Accept mismatch.")
        return cls(reader, writer, open_timeout=open_timeout)

    async def _write_control(self, opcode: int, payload: bytes) -> None:
        with contextlib.suppress(Exception):
            async with self._write_lock:
                if self._closed and opcode != OP_CLOSE:
                    return
                self._writer.write(_encode_frame(opcode, payload, mask=True))
                await asyncio.wait_for(self._writer.drain(), self._open_timeout)

    async def send(self, text: str) -> None:
        if self._closed:
            raise CDPConnectionClosed("WebSocket is closed; cannot send.")
        frame = _encode_frame(OP_TEXT, text.encode("utf-8"), mask=True)
        try:
            async with self._write_lock:
                if self._closed:
                    raise CDPConnectionClosed("WebSocket is closed; cannot send.")
                self._writer.write(frame)
                await asyncio.wait_for(self._writer.drain(), self._open_timeout)
        except TimeoutError as exc:
            raise CDPConnectionClosed("WebSocket send timed out.") from exc
        except OSError as exc:
            raise CDPConnectionClosed(f"WebSocket send failed: {exc}") from exc

    async def ping(self, payload: bytes = b"") -> None:
        if self._closed:
            raise CDPConnectionClosed("WebSocket is closed; cannot ping.")
        frame = _encode_frame(OP_PING, payload, mask=True)
        async with self._write_lock:
            if self._closed:
                raise CDPConnectionClosed("WebSocket is closed; cannot ping.")
            self._writer.write(frame)
            await asyncio.wait_for(self._writer.drain(), self._open_timeout)

    async def _drain_bytes(self, count: int) -> None:
        remaining = count
        while remaining > 0:
            chunk = await self._reader.readexactly(min(remaining, _DRAIN_CHUNK))
            remaining -= len(chunk)

    async def _read_frame(self) -> tuple[bool, int, bytes, bool, int | None, int]:
        reader = self._reader
        first = await reader.readexactly(2)
        if first[0] & 0x70:
            raise BrowserError("unavailable", "WebSocket frame set unnegotiated RSV bits.")
        fin = bool(first[0] & 0x80)
        opcode = first[0] & 0x0F
        if bool(first[1] & 0x80):
            raise BrowserError("unavailable", "Server WebSocket frame must not be masked.")
        length = first[1] & 0x7F
        if opcode >= 0x8 and (not fin or length > 125):
            raise BrowserError("unavailable", "Invalid WebSocket control frame.")
        if length == 126:
            length = struct.unpack("!H", await reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await reader.readexactly(8))[0]
            if length & (1 << 63):
                raise BrowserError("unavailable", "Invalid 64-bit WebSocket frame length.")
        if length > MAX_MESSAGE_BYTES:
            head_len = min(256, length)
            head = await reader.readexactly(head_len)
            req_id = _extract_request_id(head)
            await self._drain_bytes(length - head_len)
            return fin, opcode, head, True, req_id, length
        payload = await reader.readexactly(length)
        return fin, opcode, payload, False, None, length

    async def recv(self) -> str | None:
        message = bytearray()
        head_buf = bytearray()
        message_opcode: int | None = None
        oversized = False
        oversized_req_id: int | None = None
        oversized_bytes = 0
        while True:
            try:
                fin, opcode, payload, frame_oversized, frame_req_id, raw_len = await self._read_frame()
            except asyncio.IncompleteReadError, ConnectionError, OSError:
                return None
            if opcode == OP_PING:
                await self._write_control(OP_PONG, payload)
                self.pong_event.set()
                continue
            if opcode == OP_PONG:
                self.pong_event.set()
                continue
            if opcode == OP_CLOSE:
                await self._write_control(OP_CLOSE, payload[:2])
                async with self._write_lock:
                    self._closed = True
                    await _abort(self._writer)
                return None
            if opcode == OP_CONTINUATION:
                if message_opcode is None:
                    raise BrowserError("unavailable", "Received WebSocket continuation frame without start frame.")
            elif opcode in (OP_TEXT, OP_BINARY):
                if message_opcode is not None:
                    raise BrowserError("unavailable", "Received nested WebSocket data frame.")
                message_opcode = opcode
            else:
                raise BrowserError("unavailable", f"Unsupported WebSocket opcode: {opcode}")

            self.pong_event.set()
            if len(head_buf) < 256 and payload:
                head_buf.extend(payload[: 256 - len(head_buf)])
            if oversized or frame_oversized or len(message) + len(payload) > MAX_MESSAGE_BYTES:
                if not oversized:
                    oversized = True
                    oversized_bytes = len(message) + raw_len
                    oversized_req_id = _extract_request_id(bytes(head_buf))
                    if oversized_req_id is None and frame_req_id is not None and not message:
                        oversized_req_id = frame_req_id
                    message.clear()
                else:
                    oversized_bytes += raw_len
                    if oversized_req_id is None and head_buf:
                        oversized_req_id = _extract_request_id(bytes(head_buf))
                if fin:
                    raise FrameTooLarge(request_id=oversized_req_id, size=oversized_bytes)
                continue

            message.extend(payload)
            if fin:
                try:
                    return message.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise BrowserError("unavailable", f"Invalid UTF-8 WebSocket text frame: {exc}") from exc

    async def aclose(self) -> None:
        async with self._write_lock:
            if self._closed:
                return
            self._closed = True
            with contextlib.suppress(Exception):
                self._writer.write(_encode_frame(OP_CLOSE, b"", mask=True))
                await asyncio.wait_for(self._writer.drain(), min(2.0, self._open_timeout))
            await _abort(self._writer)
