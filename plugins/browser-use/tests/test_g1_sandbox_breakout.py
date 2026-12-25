# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Windows L2 AppContainer + JobObject OS kernel breakout probes (G1 feasibility gate)."""

from __future__ import annotations

import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import pytest

BUNDLE_ROOT = Path(__file__).resolve().parents[1] / "bundle"
if str(BUNDLE_ROOT) not in sys.path:
    sys.path.insert(0, str(BUNDLE_ROOT))

from icode_browser_use.sandbox_win32 import spawn_sandboxed, win_pid_alive

PROBE_EXE = (
    Path(__file__).resolve().parents[1]
    / "native"
    / "browser-js"
    / "target"
    / "release"
    / "browser-js-sandbox-probe.exe"
)
HELPER_EXE = (
    Path(__file__).resolve().parents[1] / "native" / "browser-js" / "target" / "release" / "browser-js-helper.exe"
)
WIN32_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="Windows L2 AppContainer probe requires win32")
_ALLOWED_SYSTEM_DLL_PREFIXES = (
    "api-ms-win-",
    "ext-ms-win-",
)
_ALLOWED_SYSTEM_DLLS = frozenset(
    {
        "kernel32.dll",
        "msvcrt.dll",
        "ntdll.dll",
        "advapi32.dll",
        "bcrypt.dll",
        "bcryptprimitives.dll",
        "user32.dll",
        "userenv.dll",
        "ws2_32.dll",
        "sechost.dll",
        "ucrtbase.dll",
        "rpcrt4.dll",
        "ole32.dll",
        "oleaut32.dll",
        "dbghelp.dll",
    }
)


def _pe_imports(path: Path) -> list[str]:
    data = path.read_bytes()
    pe_off = struct.unpack_from("<I", data, 0x3C)[0]
    coff = pe_off + 4
    num_sec = struct.unpack_from("<H", data, coff + 2)[0]
    opt_sz = struct.unpack_from("<H", data, coff + 16)[0]
    opt = coff + 20
    magic = struct.unpack_from("<H", data, opt)[0]
    dd_off = opt + (112 if magic == 0x20B else 96)
    imp_rva = struct.unpack_from("<I", data, dd_off + 8)[0]
    sec_off = opt + opt_sz
    secs: list[tuple[int, int, int]] = []
    for i in range(num_sec):
        o = sec_off + i * 40
        vsz, vrva, rsz, rptr = struct.unpack_from("<IIII", data, o + 8)
        secs.append((vrva, max(vsz, rsz), rptr))

    def _rva_to_off(rva: int) -> int | None:
        for vrva, sz, rptr in secs:
            if vrva <= rva < vrva + sz:
                return rptr + (rva - vrva)
        return None

    off = _rva_to_off(imp_rva)
    dlls: list[str] = []
    while off is not None:
        ilt, ts, fc, name_rva, iat = struct.unpack_from("<IIIII", data, off)
        if not any((ilt, ts, fc, name_rva, iat)):
            break
        noff = _rva_to_off(name_rva)
        if noff is None:
            break
        end = data.index(b"\x00", noff)
        dlls.append(data[noff:end].decode("ascii", "replace"))
        off += 20
    return dlls


def _run_unsandboxed(args: list[str], timeout_s: float = 10.0) -> tuple[int, dict[str, Any]]:
    proc = subprocess.run(
        [str(PROBE_EXE), *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=timeout_s,
        check=False,
    )
    payload = json.loads(proc.stdout.strip()) if proc.stdout.strip() else {}
    return proc.returncode, payload


def _run_sandboxed(
    args: list[str], *, memory_limit_bytes: int = 128 * 1024 * 1024, timeout_s: float = 10.0
) -> tuple[int | None, bytes, bytes, Path, int]:
    proc = spawn_sandboxed(
        PROBE_EXE,
        args,
        memory_limit_bytes=memory_limit_bytes,
        active_process_limit=1,
    )
    pid = proc.pid
    temp_dir = proc.temp_dir
    try:
        stdout, _ = proc.read_stdout_bounded(timeout_s=timeout_s)
        stderr, _ = proc.read_stderr_bounded(timeout_s=1.0)
        exit_code = proc.wait_exit(timeout_s=2.0)
        return exit_code, stdout, stderr, temp_dir, pid
    finally:
        assert proc.kill_and_cleanup(timeout_s=3.0)


@WIN32_ONLY
def test_probe_pe_zero_external_dlls() -> None:
    assert PROBE_EXE.is_file(), f"Missing probe binary: {PROBE_EXE}"
    dlls = _pe_imports(PROBE_EXE)
    size_bytes = PROBE_EXE.stat().st_size
    assert dlls, "PE import table unexpectedly empty"
    disallowed = [
        d
        for d in dlls
        if d.lower() not in _ALLOWED_SYSTEM_DLLS and not d.lower().startswith(_ALLOWED_SYSTEM_DLL_PREFIXES)
    ]
    print(f"PROBE_SIZE={size_bytes} PE_DLLS={dlls}")
    assert not disallowed, f"Non-system DLL imports detected: {disallowed}"


@WIN32_ONLY
def test_breakout_1_loopback_tcp_denied() -> None:
    accepted: list[tuple[str, int]] = []
    stop = threading.Event()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    srv.settimeout(0.1)
    port = int(srv.getsockname()[1])

    def _accept_loop() -> None:
        while not stop.is_set():
            try:
                conn, addr = srv.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            accepted.append(addr)
            conn.close()

    t = threading.Thread(target=_accept_loop, daemon=True)
    t.start()
    try:
        # Positive control: unsandboxed MUST connect.
        ctrl_rc, ctrl_out = _run_unsandboxed(["--probe", "net_loopback", str(port)])
        assert ctrl_rc == 0 and ctrl_out.get("ok") is True, f"Control failed: {ctrl_out}"
        assert len(accepted) == 1
        accepted.clear()

        # Sandboxed AppContainer MUST be denied by kernel.
        rc, out_b, err_b, temp_dir, pid = _run_sandboxed(["--probe", "net_loopback", str(port)])
        out = json.loads(out_b.decode("utf-8").strip())
        print(
            f"BREAKOUT_1_NET: rc={rc} out={out} err={err_b.decode('utf-8', 'replace').strip()!r} accepted={len(accepted)}"
        )
        assert out.get("ok") is False, f"AppContainer unexpectedly connected to loopback: {out}"
        assert len(accepted) == 0, f"Loopback listener accepted sandboxed connection: {accepted}"
        assert not win_pid_alive(pid)
        assert not temp_dir.exists()
    finally:
        stop.set()
        srv.close()
        t.join(timeout=2.0)


@WIN32_ONLY
def test_breakout_2_userprofile_fs_denied() -> None:
    user_profile = Path(os.environ["USERPROFILE"])
    fd, raw_path = tempfile.mkstemp(prefix=".icode-sbx-sentinel-", dir=user_profile)
    os.write(fd, b"SECRET-SENTINEL")
    os.close(fd)
    sentinel = Path(raw_path)
    try:
        # Positive control: unsandboxed reads it cleanly.
        ctrl_rc, ctrl_out = _run_unsandboxed(["--probe", "fs_read", str(sentinel)])
        assert ctrl_rc == 0 and ctrl_out.get("ok") is True and ctrl_out.get("bytes") == 15

        # Sandboxed AppContainer MUST get ERROR_ACCESS_DENIED (5).
        rc, out_b, err_b, temp_dir, pid = _run_sandboxed(["--probe", "fs_read", str(sentinel)])
        out = json.loads(out_b.decode("utf-8").strip())
        print(f"BREAKOUT_2_FS: rc={rc} out={out} err={err_b.decode('utf-8', 'replace').strip()!r}")
        assert out.get("ok") is False, f"AppContainer unexpectedly read %USERPROFILE% file: {out}"
        assert out.get("error_code") == 5, f"Expected ERROR_ACCESS_DENIED (5), got: {out}"
        assert not win_pid_alive(pid)
        assert not temp_dir.exists()
    finally:
        sentinel.unlink(missing_ok=True)


@WIN32_ONLY
def test_breakout_3_spawn_cmd_denied() -> None:
    # Positive control: unsandboxed spawns cmd.exe cleanly.
    ctrl_rc, ctrl_out = _run_unsandboxed(["--probe", "spawn_cmd"])
    assert ctrl_rc == 0 and ctrl_out.get("ok") is True and ctrl_out.get("stdout") == "hi"

    # Sandboxed AppContainer + JobObject(ActiveProcessLimit=1) MUST deny spawning cmd.exe.
    rc, out_b, err_b, temp_dir, pid = _run_sandboxed(["--probe", "spawn_cmd"])
    out = json.loads(out_b.decode("utf-8").strip())
    print(f"BREAKOUT_3_SPAWN: rc={rc} out={out} err={err_b.decode('utf-8', 'replace').strip()!r}")
    assert out.get("ok") is False, f"AppContainer+JobObject unexpectedly spawned cmd.exe: {out}"
    assert not win_pid_alive(pid)
    assert not temp_dir.exists()


@WIN32_ONLY
def test_breakout_4_memory_cap_256m_denied() -> None:
    # Positive control: unsandboxed allocates 256 MiB cleanly.
    ctrl_rc, ctrl_out = _run_unsandboxed(["--probe", "alloc_256m"])
    assert ctrl_rc == 0 and ctrl_out.get("ok") is True and ctrl_out.get("allocated_mb") == 256

    # Sandboxed JobObject(128 MiB limit) MUST deny reaching 256 MiB (either allocation error or killed).
    rc, out_b, err_b, temp_dir, pid = _run_sandboxed(["--probe", "alloc_256m"], memory_limit_bytes=128 * 1024 * 1024)
    text = out_b.decode("utf-8", "replace").strip()
    print(f"BREAKOUT_4_MEM: rc={rc} out={text!r} err={err_b.decode('utf-8', 'replace').strip()!r}")
    if text:
        out = json.loads(text)
        assert out.get("ok") is False and int(out.get("allocated_mb", 0)) < 256
    else:
        assert rc not in (None, 0)
    assert not win_pid_alive(pid)
    assert not temp_dir.exists()


@WIN32_ONLY
def test_breakout_5_infinite_spin_killed_cleanly() -> None:
    proc = spawn_sandboxed(PROBE_EXE, ["--probe", "spin"], memory_limit_bytes=128 * 1024 * 1024, active_process_limit=1)
    pid = proc.pid
    temp_dir = proc.temp_dir
    time.sleep(0.3)
    assert win_pid_alive(pid), "Spin probe exited prematurely before kill test"
    t0 = time.monotonic()
    exited = proc.kill_and_cleanup(timeout_s=3.0)
    elapsed = time.monotonic() - t0
    print(f"BREAKOUT_5_SPIN: pid={pid} exited={exited} kill_elapsed_s={elapsed:.3f} temp_exists={temp_dir.exists()}")
    assert exited is True
    assert elapsed < 3.0
    assert not win_pid_alive(pid)
    assert not temp_dir.exists()


def _run_helper_in_sandbox(
    code: str, *, timeout_ms: int = 5000, memory_limit_bytes: int = 128 * 1024 * 1024
) -> tuple[int | None, list[dict[str, Any]], bytes]:
    proc = spawn_sandboxed(HELPER_EXE, memory_limit_bytes=memory_limit_bytes, active_process_limit=1)
    try:
        hello = json.dumps({"v": 1, "op": "hello"}) + "\n"
        proc.write_stdin(hello.encode("utf-8"))
        buf = bytearray()
        frames: list[dict[str, Any]] = []
        deadline = time.monotonic() + (timeout_ms / 1000.0) + 3.0
        sent_run = False
        while time.monotonic() < deadline:
            data, eof = proc.poll_read_pipe(stderr=False)
            if data:
                buf.extend(data)
                while b"\n" in buf:
                    nl = buf.index(b"\n")
                    line = bytes(buf[:nl]).strip()
                    del buf[: nl + 1]
                    if line:
                        frame = json.loads(line.decode("utf-8"))
                        frames.append(frame)
                        if frame.get("op") == "hello" and not sent_run:
                            run_msg = (
                                json.dumps(
                                    {
                                        "v": 1,
                                        "op": "run",
                                        "run": "sbx-1",
                                        "code": code,
                                        "timeout_ms": timeout_ms,
                                        "readonly": True,
                                    }
                                )
                                + "\n"
                            )
                            proc.write_stdin(run_msg.encode("utf-8"))
                            sent_run = True
                if any(f.get("op") in {"done", "error"} for f in frames):
                    break
                continue
            if eof:
                break
            time.sleep(0.005)
        stderr, _ = proc.read_stderr_bounded(timeout_s=0.5)
        rc = proc.wait_exit(timeout_s=2.0)
        return rc, frames, stderr
    finally:
        assert proc.kill_and_cleanup(timeout_s=3.0)


@WIN32_ONLY
def test_helper_pe_zero_external_dlls() -> None:
    assert HELPER_EXE.is_file(), f"Missing helper binary: {HELPER_EXE}"
    dlls = _pe_imports(HELPER_EXE)
    size_bytes = HELPER_EXE.stat().st_size
    disallowed = [
        d
        for d in dlls
        if d.lower() not in _ALLOWED_SYSTEM_DLLS and not d.lower().startswith(_ALLOWED_SYSTEM_DLL_PREFIXES)
    ]
    print(f"HELPER_SIZE={size_bytes} PE_DLLS={dlls}")
    assert not disallowed, f"Non-system DLL imports in helper: {disallowed}"


@WIN32_ONLY
def test_helper_sandbox_blocks_eval_function_and_host_globals() -> None:
    code = """
    const checks = {};
    for (const [k, fn] of [
      ["eval", () => eval("1+1")],
      ["indirect_eval", () => (0, eval)("1+1")],
      ["Function", () => new Function("return 1")()],
      ["fn_ctor", () => (() => {}).constructor("return 1")()],
      ["async_fn_ctor", () => (async () => {}).constructor("return 1")()],
    ]) {
      try { fn(); checks[k] = "ALLOWED"; } catch (e) { checks[k] = "BLOCKED"; }
    }
    return {
      checks,
      globals: {
        std: typeof std,
        os: typeof os,
        fetch: typeof fetch,
        require: typeof require,
        process: typeof process,
        rpc_global: typeof globalThis.__icode_rpc__,
      },
      has_rpc_prop: Object.getOwnPropertyNames(globalThis).includes("__icode_rpc__"),
    };
    """
    rc, frames, _err = _run_helper_in_sandbox(code)
    assert rc == 0, f"Helper exited {rc}: frames={frames}"
    done = next(f for f in frames if f.get("op") == "done")
    res = done["value"]
    assert all(v == "BLOCKED" for v in res["checks"].values()), f"Dynamic eval escape: {res}"
    assert all(v == "undefined" for v in res["globals"].values()), f"Host globals leaked: {res}"
    assert res["has_rpc_prop"] is False, f"__icode_rpc__ leaked onto globalThis: {res}"


@WIN32_ONLY
def test_helper_sandbox_stops_infinite_loop_and_oom() -> None:
    # 1. Boa loop iteration limit catches while(true){} cleanly in userspace.
    rc, frames, _err = _run_helper_in_sandbox("while (true) {}", timeout_ms=3000)
    err_frame = next((f for f in frames if f.get("op") == "error"), None)
    assert err_frame is not None, f"Infinite loop did not terminate with error: rc={rc} frames={frames}"

    # 2. Memory bomb under 128 MiB JobObject hard limit MUST fail/terminate cleanly.
    oom_code = (
        "const a = []; for (let i = 0; i < 64; i++) { a.push(new Uint8Array(8 * 1024 * 1024)); } return a.length;"
    )
    rc_oom, frames_oom, _ = _run_helper_in_sandbox(oom_code, timeout_ms=5000, memory_limit_bytes=128 * 1024 * 1024)
    done_oom = next((f for f in frames_oom if f.get("op") == "done"), None)
    assert done_oom is None, f"OOM bomb unexpectedly succeeded: rc={rc_oom} frames={frames_oom}"


@WIN32_ONLY
@pytest.mark.asyncio
async def test_async_akill_and_cleanup_nonblocking_and_double_cancel_safe() -> None:
    import asyncio

    # 1. Normal async cleanup yields to event loop and leaves zero residue.
    proc = spawn_sandboxed(PROBE_EXE, ["--probe", "spin"], memory_limit_bytes=128 * 1024 * 1024, active_process_limit=1)
    pid, temp_dir = proc.pid, proc.temp_dir
    await asyncio.sleep(0.1)
    assert win_pid_alive(pid)
    ticks = 0

    async def _heartbeat() -> None:
        nonlocal ticks
        for _ in range(5):
            ticks += 1
            await asyncio.sleep(0)

    exited, _ = await asyncio.gather(proc.akill_and_cleanup(timeout_s=3.0), _heartbeat())
    assert exited is True
    assert ticks == 5
    assert not win_pid_alive(pid)
    assert not temp_dir.exists()

    # 2. Cancelling akill_and_cleanup mid-await still terminates process and deletes temp dir.
    proc2 = spawn_sandboxed(
        PROBE_EXE, ["--probe", "spin"], memory_limit_bytes=128 * 1024 * 1024, active_process_limit=1
    )
    pid2, temp_dir2 = proc2.pid, proc2.temp_dir
    await asyncio.sleep(0.1)
    task = asyncio.create_task(proc2.akill_and_cleanup(timeout_s=3.0))
    await asyncio.sleep(0)  # Enter akill_and_cleanup before cancelling mid-await.
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not win_pid_alive(pid2)
    assert not temp_dir2.exists()


@WIN32_ONLY
def test_spawn_sandboxed_readonly_acl_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    from icode_browser_use import sandbox_win32 as sbx

    # Warm once so the exe already carries the AppContainer RX ACL, then clear cache and simulate read-only dir.
    warm = spawn_sandboxed(PROBE_EXE, ["--probe", "spawn_cmd"])
    warm.kill_and_cleanup(timeout_s=3.0)
    sbx._GRANTED_EXE_KEYS.clear()

    def _deny_acl(*_args: Any, **_kwargs: Any) -> None:
        raise sbx.SandboxError("simulated read-only install directory")

    monkeypatch.setattr(sbx, "grant_appcontainer_read_exec", _deny_acl)
    proc = spawn_sandboxed(PROBE_EXE, ["--probe", "spawn_cmd"])
    try:
        out_b, _ = proc.read_stdout_bounded(timeout_s=5.0)
        out = json.loads(out_b.decode("utf-8").strip())
        assert out.get("ok") is False  # Still sandboxed and running!
    finally:
        assert proc.kill_and_cleanup(timeout_s=3.0)


@WIN32_ONLY
def test_g1_win32_ffi_abi_layout_and_bindings() -> None:
    import ctypes

    from icode_browser_use import _sandbox_win32_ffi as ffi

    if ctypes.sizeof(ctypes.c_void_p) == 8:
        expected_sizes = {
            ffi.SECURITY_ATTRIBUTES: 24,
            ffi.SECURITY_CAPABILITIES: 24,
            ffi.STARTUPINFOEXW: 112,
            ffi.PROCESS_INFORMATION: 24,
            ffi.JOBOBJECT_EXTENDED_LIMIT_INFORMATION: 144,
            ffi.EXPLICIT_ACCESS_W: 48,
        }
        for struct_cls, expected in expected_sizes.items():
            assert ctypes.sizeof(struct_cls) == expected, (
                f"{struct_cls.__name__} sizeof mismatch: {ctypes.sizeof(struct_cls)} != {expected}"
            )

    kernel = ffi.k32()
    adv = ffi.advapi()
    uenv = ffi.userenv()
    assert kernel is ffi.k32()
    assert adv is ffi.advapi()
    assert uenv is ffi.userenv()
    assert len(kernel.CreateProcessW.argtypes) == 10
    assert kernel.CreateProcessW.restype is not None
    assert len(kernel.SetInformationJobObject.argtypes) == 4
    assert kernel.SetInformationJobObject.restype is not None
    assert len(adv.SetNamedSecurityInfoW.argtypes) == 7
    assert adv.SetNamedSecurityInfoW.restype is not None
    assert len(uenv.CreateAppContainerProfile.argtypes) == 6
    assert uenv.CreateAppContainerProfile.restype is not None
