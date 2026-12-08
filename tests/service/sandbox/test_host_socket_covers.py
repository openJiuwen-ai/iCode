# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Offline and guarded sandboxes cannot connect to sockets that host programs listen on.

A read-only mount and Landlock leave ``connect()`` to a visible socket file
open, so each place the mounts show one gets ``/dev/null`` bound over it, and
a sandbox that a socket bound later can reach is stopped and replaced. The
argv checks build ``BwrapConfig``; the last test runs a real bubblewrap when
this host can start one.
"""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path

import pytest

from tests.support.waiting import ENGINE_TURN_TIMEOUT

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the sandbox engine runs on POSIX hosts")

_DEV_NULL_COVER = ("--ro-bind", "/dev/null")


@pytest.fixture
def short_dir() -> Iterator[Path]:
    # Socket paths are short; pytest's tmp_path can exceed the limit on macOS.
    directory = Path(os.path.realpath(tempfile.mkdtemp(prefix="hsc")))
    yield directory
    shutil.rmtree(directory, ignore_errors=True)


def _listen(path: Path) -> socket.socket:
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(path))
    server.listen(1)
    return server


def _socket_covers(argv: list[str]) -> list[str]:
    return [argv[index + 2] for index in range(len(argv) - 2) if tuple(argv[index : index + 2]) == _DEV_NULL_COVER]


def _workspace(short_dir: Path) -> tuple[str, str]:
    workspace = short_dir / "ws"
    workspace.mkdir()
    return str(workspace), str(workspace / "docker.sock")


def test_a_socket_in_the_workspace_gets_dev_null_after_every_other_mount(short_dir: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, sock = _workspace(short_dir)
    config = BwrapConfig(
        command=["true"],
        rw_binds=[(workspace, workspace)],
        extra_args=["--tmpfs", "/run"],
        host_sockets=[sock],
    )
    argv, view = config.to_args_with_view()
    assert _socket_covers(argv) == [sock]
    cover = argv.index(sock)
    assert cover > argv.index("/run")
    assert cover > max(index for index, flag in enumerate(argv) if flag == "--bind")
    assert view.covered_sockets == (sock,)
    assert view.exposed_at(sock) == []


def test_a_remapped_bind_gets_the_cover_at_its_sandbox_location(short_dir: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, sock = _workspace(short_dir)
    config = BwrapConfig(command=["true"], ro_binds=[(workspace, "/workspace")], host_sockets=[sock])
    assert _socket_covers(config.to_args()) == ["/workspace/docker.sock"]


def test_a_bind_of_the_socket_itself_is_kept(short_dir: Path) -> None:
    """A policy that mounts a socket by name means to give the sandbox that socket."""
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, sock = _workspace(short_dir)
    config = BwrapConfig(
        command=["true"],
        rw_binds=[(workspace, workspace)],
        ro_binds=[(sock, "/var/agent.sock")],
        host_sockets=[sock],
    )
    argv, view = config.to_args_with_view()
    assert _socket_covers(argv) == [sock]
    assert view.exposed_at(sock) == []
    assert ("--ro-bind", sock, "/var/agent.sock") in zip(argv, argv[1:], argv[2:], strict=False)


def test_a_socket_no_mount_shows_needs_no_cover(short_dir: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, _sock = _workspace(short_dir)
    elsewhere = str(short_dir / "elsewhere.sock")
    argv, view = BwrapConfig(
        command=["true"],
        rw_binds=[(workspace, workspace)],
        host_sockets=[elsewhere],
    ).to_args_with_view()
    assert _socket_covers(argv) == []
    assert view.covered_sockets == ()


def test_a_socket_a_later_tmpfs_hides_needs_no_cover_unless_it_is_mounted_again(short_dir: Path) -> None:
    """bwrap could not create a cover's mount point on a read-only tmpfs, and nothing is there to cover."""
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    base = str(short_dir)
    private = os.path.join(base, "private")
    hidden_sock = os.path.join(private, "a.sock")
    rebound = os.path.join(private, "ws")
    rebound_sock = os.path.join(rebound, "b.sock")
    chrys = os.path.join(base, "chrys")
    os.makedirs(chrys)
    masked_sock = os.path.join(chrys, "c.sock")
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(base, base)],
        extra_args=["--tmpfs", private, "--bind", rebound, rebound],
        hidden_host_dirs=[chrys],
        host_sockets=[hidden_sock, rebound_sock, masked_sock],
    )
    argv, view = config.to_args_with_view()
    assert _socket_covers(argv) == [rebound_sock]
    assert view.covered_sockets == (rebound_sock,)


def test_a_socket_inside_a_workspace_inside_a_covered_home_is_covered(tmp_path: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var = os.path.realpath(tmp_path / "var")
    homes = os.path.join(var, "home")
    workspace = os.path.join(homes, "user", "proj")
    os.makedirs(workspace)
    in_home = os.path.join(homes, "user", "agent.sock")
    in_workspace = os.path.join(workspace, "dev.sock")
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(var, var)],
        rw_binds=[(workspace, workspace)],
        enumerated_ro_binds=[(var, var)],
        withheld_host_dirs=[homes],
        host_sockets=[in_home, in_workspace],
    )
    argv = config.to_args()
    assert _socket_covers(argv) == [in_workspace]
    assert argv.index(in_workspace) > len(argv) - argv[::-1].index("--remount-ro") - 1


def test_an_extra_argument_the_view_cannot_follow_is_refused(short_dir: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, sock = _workspace(short_dir)
    config = BwrapConfig(
        command=["true"],
        rw_binds=[(workspace, workspace)],
        extra_args=["--overlay-src", workspace],
        host_sockets=[sock],
    )
    with pytest.raises(ValueError, match="--overlay-src"):
        config.to_args()


def test_the_socket_table_lists_bound_pathnames_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from jiuwenbox.server.runtime import process as process_module

    table = tmp_path / "unix"
    table.write_text(
        "Num       RefCount Protocol Flags    Type St Inode Path\n"
        "0000000000000000: 00000002 00000000 00010000 0001 01 31337 /home/u/.docker/desktop/docker.sock\n"
        "0000000000000000: 00000002 00000000 00010000 0001 01 4242 @/tmp/.X11-unix/X0\n"
        "0000000000000000: 00000003 00000000 00000000 0001 03 5151\n"
        "0000000000000000: 00000002 00000000 00010000 0001 01 6161 relative.sock\n"
        "0000000000000000: 00000002 00000000 00010000 0005 01 7171 /srv/with space.sock\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(process_module, "_PROC_NET_UNIX", str(table))
    assert process_module._host_unix_sockets() == [
        ("31337", "/home/u/.docker/desktop/docker.sock"),
        ("7171", "/srv/with space.sock"),
    ]
    monkeypatch.setattr(process_module, "_PROC_NET_UNIX", str(tmp_path / "missing"))
    assert process_module._host_unix_sockets() == []


def test_the_guard_reports_a_socket_bound_later_or_replaced_where_the_sandbox_reaches_it(
    short_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from jiuwenbox.server.runtime.process import _SocketGuard
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, covered_path = _workspace(short_dir)
    outside_path = str(short_dir / "outside.sock")
    later_path = os.path.join(workspace, "later.sock")
    covered = _listen(Path(covered_path))
    outside = _listen(Path(outside_path))
    try:
        _argv, view = BwrapConfig(
            command=["true"],
            rw_binds=[(workspace, workspace)],
            host_sockets=[covered_path, outside_path],
        ).to_args_with_view()
        table = [("1", covered_path), ("2", outside_path)]
        monkeypatch.setattr("jiuwenbox.server.runtime.process._host_unix_sockets", lambda: list(table))
        guard = _SocketGuard.covering(view)
        assert guard.exposed(table) is None
        assert ("2", outside_path) in guard.unreachable
        later = _listen(Path(later_path))
        with later:
            assert guard.exposed([*table, ("3", later_path)]) == later_path
        os.unlink(later_path)
        assert guard.exposed([*table, ("3", later_path)]) is None
        covered.close()
        os.unlink(covered_path)
        assert guard.exposed(table) is None
        covered = _listen(Path(covered_path))
        assert guard.exposed([("4", covered_path), ("2", outside_path)]) == covered_path
    finally:
        covered.close()
        outside.close()


def test_the_runtime_covers_host_sockets_only_when_the_network_is_restricted(
    short_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from jiuwenbox.models.policy import BindMount, FilesystemPolicy, NamespacePolicy, NetworkMode, SecurityPolicy
    from jiuwenbox.server.runtime import process as process_module
    from jiuwenbox.server.runtime.process import ProcessRuntime

    workspace, sock = _workspace(short_dir)
    monkeypatch.setattr(process_module, "JIUWENBOX_HOME", short_dir / "missing-engine-home")
    unlinked = os.path.join(workspace, "unlinked.sock")
    monkeypatch.setattr(process_module, "_host_unix_sockets", lambda: [("9", sock), ("10", unlinked)])
    runtime = ProcessRuntime()

    def build(mode: NetworkMode) -> list[str]:
        policy = SecurityPolicy(
            namespace=NamespacePolicy(user=True),
            filesystem_policy=FilesystemPolicy(
                bind_mounts=[BindMount(host_path=workspace, sandbox_path=workspace, mode="rw")],
            ),
        )
        policy.network.mode = mode
        return runtime._build_sandbox_bwrap_args(
            "box",
            policy,
            ["true"],
            workdir=None,
            sandbox_env=None,
            netns_attached=False,
            seccomp_fd=None,
        )

    with _listen(Path(sock)), _listen(Path(unlinked)):
        os.unlink(unlinked)
        assert _socket_covers(build(NetworkMode.OFFLINE)) == [sock]
        assert runtime._socket_guards["box"].covered[sock] is not None
        assert not os.path.lexists(unlinked)
        assert _socket_covers(build(NetworkMode.HOST)) == []
        assert "box" not in runtime._socket_guards


def test_only_sockets_whose_files_exist_get_covers(short_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A listed path with no socket file there would need bwrap to create the cover's mount point."""
    from jiuwenbox.server.runtime import process as process_module

    real_dir = short_dir / "real"
    real_dir.mkdir()
    (short_dir / "link").symlink_to(real_dir, target_is_directory=True)
    unlinked = str(short_dir / "unlinked.sock")
    regular = short_dir / "regular.sock"
    regular.write_text("", encoding="utf-8")
    table = [
        ("1", str(short_dir / "link" / "live.sock")),
        ("2", unlinked),
        ("3", str(regular)),
        ("4", str(short_dir / "other-namespace" / "x.sock")),
        ("5", str(real_dir / "live.sock")),
    ]
    monkeypatch.setattr(process_module, "_host_unix_sockets", lambda: table)
    with _listen(real_dir / "live.sock"), _listen(Path(unlinked)):
        os.unlink(unlinked)
        assert process_module._present_host_sockets() == [str(real_dir / "live.sock")]


@pytest.mark.skipif(not os.path.exists("/proc/net/unix"), reason="the socket table is Linux's")
def test_a_socket_this_process_listens_on_is_in_the_table(short_dir: Path) -> None:
    from jiuwenbox.server.runtime import process as process_module

    path = short_dir / "probe.sock"
    with _listen(path):
        assert str(path) in {listed for _inode, listed in process_module._host_unix_sockets()}


class _Runtime:
    def __init__(self, exposed: str | None) -> None:
        self.exposed = exposed
        self.stopped: list[str] = []
        self.execs = 0

    async def exposed_host_socket(self, sandbox_id: str) -> str | None:
        del sandbox_id
        return self.exposed

    async def is_running(self, sandbox_id: str) -> bool:
        return sandbox_id not in self.stopped

    async def stop(self, sandbox_id: str, timeout: float = 10.0) -> None:
        del timeout
        self.stopped.append(sandbox_id)

    async def exec(self, sandbox_id: str, request: object) -> object:
        del sandbox_id, request
        self.execs += 1
        raise AssertionError("a sandbox that reaches a host socket ran a command")


class _Audit:
    def log(self, *_args: object, **_kwargs: object) -> None:
        return None


def _manager(tmp_path: Path, runtime: _Runtime) -> object:
    from jiuwenbox.models.sandbox import SandboxPhase, SandboxRef
    from jiuwenbox.server.policy_engine import PolicyEngine
    from jiuwenbox.server.sandbox_manager import SandboxManager

    manager = SandboxManager(
        runtime=runtime,  # type: ignore[arg-type]
        policy_engine=PolicyEngine(policies_dir=tmp_path / "policies"),
        audit_logger=_Audit(),  # type: ignore[arg-type]
        state_dir=tmp_path / "state",
        policy_path=tmp_path / "missing-policy.yaml",
        update_policy_path=tmp_path / "missing-updates.yaml",
    )
    manager._sandboxes["sb-1"] = SandboxRef(id="sb-1", phase=SandboxPhase.READY, runtime="process")
    return manager


async def test_a_sandbox_that_reaches_a_new_host_socket_is_stopped_and_not_ready(tmp_path: Path) -> None:
    from jiuwenbox.models.sandbox import SandboxPhase

    runtime = _Runtime("/home/u/.docker/desktop/docker.sock")
    manager = _manager(tmp_path, runtime)
    ref = await manager.get_sandbox("sb-1")  # type: ignore[attr-defined]
    assert ref.phase == SandboxPhase.ERROR
    assert runtime.stopped == ["sb-1"]
    assert ref.error_message is not None and "host Unix socket" in ref.error_message
    assert "docker.sock" not in ref.error_message


async def test_exec_in_a_sandbox_that_reaches_a_new_host_socket_is_refused(tmp_path: Path) -> None:
    from jiuwenbox.server.sandbox_manager import SandboxExecRequest, SandboxStateError

    runtime = _Runtime("/srv/agent.sock")
    manager = _manager(tmp_path, runtime)
    with pytest.raises(SandboxStateError, match="state is error"):
        await manager.exec_in_sandbox("sb-1", SandboxExecRequest(command=["true"], timeout=30))  # type: ignore[attr-defined]
    assert runtime.stopped == ["sb-1"]
    assert runtime.execs == 0


async def test_a_sandbox_that_reaches_no_new_host_socket_stays_ready(tmp_path: Path) -> None:
    from jiuwenbox.models.sandbox import SandboxPhase

    runtime = _Runtime(None)
    manager = _manager(tmp_path, runtime)
    ref = await manager.get_sandbox("sb-1")  # type: ignore[attr-defined]
    assert ref.phase == SandboxPhase.READY
    assert runtime.stopped == []


def _bwrap_runs(argv: list[str]) -> bool:
    if sys.platform != "linux" or shutil.which("bwrap") is None:
        return False
    try:
        probe = subprocess.run(
            argv,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=ENGINE_TURN_TIMEOUT,
            check=False,
        )
    except OSError, subprocess.TimeoutExpired:
        return False
    return probe.returncode == 0


def test_under_real_bubblewrap_a_covered_host_socket_refuses_the_connection(short_dir: Path) -> None:
    """Without the cover, a sandbox with its own network namespace still connects: the positive control."""
    from jiuwenbox.models.policy import BindRootEntries
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, sock = _workspace(short_dir)
    python = os.path.realpath(sys.executable)
    connect = [
        python,
        "-c",
        (
            "import socket, sys\n"
            "client = socket.socket(socket.AF_UNIX)\n"
            "try:\n"
            "    client.connect(sys.argv[1])\n"
            "except OSError as exc:\n"
            "    print('refused', exc.errno)\n"
            "else:\n"
            "    print('connected')\n"
        ),
        sock,
    ]

    def _argv(host_sockets: list[str]) -> list[str]:
        config = BwrapConfig(command=connect, unshare_ipc=False, unshare_cgroup=False, unshare_uts=False)
        BwrapConfig._apply_bind_root_entries(
            config,
            BindRootEntries(host_root="/", sandbox_path="/", exclude=["run", "tmp", "home", "root"]),
        )
        config.rw_binds.append((workspace, workspace))
        interpreter_root = os.path.dirname(os.path.dirname(python))
        config.ro_binds.append((interpreter_root, interpreter_root))
        config.host_sockets = host_sockets
        return config.to_args()

    if not _bwrap_runs([*_argv([])[: -len(connect)], "true"]):
        pytest.skip("bubblewrap cannot start a sandbox on this host")
    with _listen(Path(sock)):
        results = {}
        for label, host_sockets in (("open", []), ("covered", [sock])):
            run = subprocess.run(
                _argv(host_sockets),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=ENGINE_TURN_TIMEOUT,
                check=False,
            )
            assert run.returncode == 0, run.stderr
            results[label] = run.stdout.strip()
    assert results["open"] == "connected"
    assert results["covered"].startswith("refused ")


def test_under_real_bubblewrap_an_unlinked_socket_still_listening_does_not_stop_the_sandbox(short_dir: Path) -> None:
    """The table keeps the path of a socket whose file is gone; a cover there cannot be mounted read-only."""
    from jiuwenbox.server.runtime import process as process_module
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    shown = short_dir / "shown"
    shown.mkdir()
    gone = str(shown / "gone.sock")

    def _argv(host_sockets: list[str]) -> list[str]:
        config = BwrapConfig(command=["true"], unshare_ipc=False, unshare_cgroup=False, unshare_uts=False)
        for top in ("/usr", "/bin", "/lib", "/lib64", "/etc"):
            if os.path.exists(top):
                config.ro_binds.append((top, top))
        config.ro_binds.append((str(shown), str(shown)))
        config.host_sockets = host_sockets
        return config.to_args()

    if not os.path.exists("/proc/net/unix") or not _bwrap_runs(_argv([])):
        pytest.skip("bubblewrap cannot start a sandbox on this host")
    with _listen(Path(gone)):
        os.unlink(gone)
        assert gone in {listed for _inode, listed in process_module._host_unix_sockets()}
        present = process_module._present_host_sockets()
        assert gone not in present
        runs = {}
        for label, host_sockets in (("unfiltered", [gone]), ("present", present)):
            runs[label] = subprocess.run(
                _argv(host_sockets),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=ENGINE_TURN_TIMEOUT,
                check=False,
            )
    assert runs["unfiltered"].returncode != 0
    assert "Read-only file system" in runs["unfiltered"].stderr
    assert runs["present"].returncode == 0, runs["present"].stderr
    assert not os.path.lexists(gone)


@pytest.mark.parametrize("observed_unlink", [False, True])
def test_socket_replacement_does_not_reuse_a_cover_when_file_identity_repeats(
    short_dir: Path, monkeypatch: pytest.MonkeyPatch, observed_unlink: bool
) -> None:
    from jiuwenbox.server.runtime import process as process_module
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, path = _workspace(short_dir)
    server = _listen(Path(path))
    table = [("old-listener", path)]
    monkeypatch.setattr(process_module, "_host_unix_sockets", lambda: list(table))
    try:
        _argv, view = BwrapConfig(
            command=["true"], rw_binds=[(workspace, workspace)], host_sockets=[path]
        ).to_args_with_view()
        identity = process_module._socket_identity(path)
        assert identity is not None
        guard = process_module._SocketGuard.covering(view)
        assert guard.exposed(table) is None
        if observed_unlink:
            monkeypatch.setattr(process_module, "_socket_identity", lambda _path: None)
            assert guard.exposed(table) is None
        # Inode recycling within the filesystem clock tick can repeat all
        # three stat fields; the listening socket is nevertheless a new one.
        monkeypatch.setattr(process_module, "_socket_identity", lambda _path: identity)
        table[:] = [("new-listener", path)]
        assert guard.exposed(table) == path
    finally:
        server.close()


@pytest.mark.parametrize("kind", ["0001", "0005"])
def test_the_socket_table_distinguishes_listeners_from_accepted_connections(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    from jiuwenbox.server.runtime import process as process_module

    table = tmp_path / "unix"
    table.write_text(
        "Num RefCount Protocol Flags Type St Inode Path\n"
        f"0: 00000002 00000000 00010000 {kind} 01 11 /srv/service.sock\n"
        f"0: 00000003 00000000 00000000 {kind} 03 12 /srv/service.sock\n"
        f"0: 00000002 00000000 00000000 {kind} 01 13 /srv/not-listening.sock\n"
        "0: 00000002 00000000 00000000 0002 01 14 /srv/datagram.sock\n"
        "0: 00000002 00000000 00000000 0002 03 15 /srv/connected-datagram.sock\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(process_module, "_PROC_NET_UNIX", str(table))
    assert process_module._host_unix_sockets() == [
        ("11", "/srv/service.sock"),
        ("14", "/srv/datagram.sock"),
        ("15", "/srv/connected-datagram.sock"),
    ]


@pytest.mark.skipif(not os.path.exists("/proc/net/unix"), reason="the socket table is Linux's")
@pytest.mark.parametrize("kind", [socket.SOCK_STREAM, socket.SOCK_SEQPACKET], ids=["stream", "seqpacket"])
def test_accepted_host_connections_do_not_replace_a_socket_cover(short_dir: Path, kind: int) -> None:
    from jiuwenbox.server.runtime import process as process_module
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    workspace, path = _workspace(short_dir)
    with socket.socket(socket.AF_UNIX, kind) as server:
        server.bind(path)
        server.listen(1)
        _argv, view = BwrapConfig(
            command=["true"], rw_binds=[(workspace, workspace)], host_sockets=[path]
        ).to_args_with_view()
        guard = process_module._SocketGuard.covering(view)
        identity = process_module._socket_identity(path)
        assert guard.exposed(process_module._host_unix_sockets()) is None
        with socket.socket(socket.AF_UNIX, kind) as client:
            client.connect(path)
            accepted, _address = server.accept()
            with accepted:
                assert process_module._socket_identity(path) == identity
                assert guard.exposed(process_module._host_unix_sockets()) is None
                # A real replacement is still reported while an old connection survives.
                os.unlink(path)
                with socket.socket(socket.AF_UNIX, kind) as replacement:
                    replacement.bind(path)
                    replacement.listen(1)
                    assert guard.exposed(process_module._host_unix_sockets()) == path
