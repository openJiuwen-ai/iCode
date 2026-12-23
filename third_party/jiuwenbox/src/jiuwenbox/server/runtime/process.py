# Copyright (c) Huawei Technologies Co., Ltd. 2025. All rights reserved.
"""Process-based runtime adapter (bare-metal mode).

Spawns bubblewrap once per sandbox lifecycle to start the in-sandbox daemon.
All ``exec`` and ``exec_background`` requests are served via daemon IPC so
user commands inherit the same namespace/mount/seccomp/Landlock envelope
without spawning bwrap per call.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import dataclasses
import errno
import fnmatch
import grp
import json
import logging
import os
import posixpath
import pwd
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml

from jiuwenbox.logging_config import configure_logging
from jiuwenbox.models.policy import CgroupPolicy, NetworkMode, NetworkPolicy, SecurityPolicy
from jiuwenbox.models.sandbox import (
    BackgroundExecResult,
    BackgroundJobStatus,
    BackgroundJobSummary,
    ExecResult,
    KillBackgroundJobResult,
)
from jiuwenbox.server.runtime.base import (
    RuntimeAdapter,
    RuntimeBackgroundExecRequest,
    RuntimeExecRequest,
    RuntimeFileOpResult,
)
from jiuwenbox.server.runtime.errors import BackgroundJobNotFoundError
from jiuwenbox.server.workspace import JIUWENBOX_HOME, SANDBOX_WORKSPACE
from jiuwenbox.supervisor import cgroup as cgroup_module
from jiuwenbox.supervisor import network as network_module
from jiuwenbox.supervisor.bwrap import BwrapConfig, MountView
from jiuwenbox.supervisor.daemon_ipc import (
    LISTENER_FD_ENV,
    MAX_FILE_BYTES,
    MAX_HEADER_BYTES,
    REQUEST_TYPE_BG_KILL,
    REQUEST_TYPE_BG_STATUS,
    REQUEST_TYPE_EXEC,
    REQUEST_TYPE_EXEC_BACKGROUND,
    REQUEST_TYPE_LIST_DIR,
    REQUEST_TYPE_READ_FILE,
    REQUEST_TYPE_SHUTDOWN,
    REQUEST_TYPE_WRITE_FILE,
    SANDBOX_CONTROL_SOCKET_NAME,
    SANDBOX_DAEMON_COMMAND,
    SANDBOX_DAEMON_SANDBOX_PATH,
    SANDBOX_IP_ENV,
    SANDBOX_LAUNCHER_PATH,
    SANDBOX_RESERVED_DIR,
    apply_sandbox_ip_env,
    encode_request,
    recv_frame,
    send_frame,
    send_frame_with_fds,
)
from jiuwenbox.supervisor.disk_floor import any_below_floor
from jiuwenbox.supervisor.guarded_proxy import GuardedProxy
from jiuwenbox.supervisor.landlock import encode_landlock_payload
from jiuwenbox.supervisor.seccomp import build_seccomp_filter, policy_requests_blocklist

configure_logging()
logger = logging.getLogger(__name__)
SERVER_PROTECT_PORTS_ENV = "JIUWENBOX_SERVER_PROTECT_PORTS"
# Set by iCode when sandbox.network is offline. The bundled policy file
# stays host; this process-local switch selects the runtime mode.
_NETWORK_MODE_ENV = "JIUWENBOX_NETWORK_MODE"
# Host-level firewall protection: for ``network.mode: host`` sandboxes we
# attempt to install an iptables OUTPUT block by-sandbox-uid against the
# box-server's own HTTP port, so untrusted code running inside the sandbox
# cannot ``curl http://127.0.0.1:8321/...`` and pivot through the management
# API. The default tracks the listener configured via ``JIUWENBOX_LISTEN``
# (set by ``launcher.py``); operators who run the server on a non-default
# port no longer have to remember to also bump this list. When
# ``JIUWENBOX_LISTEN`` is UDS or unparseable we fall back to the
# historical default of port 8321 so existing setups behave unchanged. The list can
# still be overridden via ``JIUWENBOX_SERVER_PROTECT_PORTS=...``
# (comma-separated integers) or disabled entirely by exporting empty.
#
# The install path needs root for ``iptables -L OUTPUT`` and ``-I OUTPUT``;
# when jiuwenbox runs unprivileged (e.g. the code-agent setup from
# ``configs/code-agent-policy.yaml``) those calls return EPERM. In that case
# we log a warning and **continue** sandbox creation without installing the
# rule rather than aborting - the user picked an unprivileged deployment and
# explicitly accepted that the box-server has no host-level protection.
LISTEN_URI_ENV = "JIUWENBOX_LISTEN"
DEFAULT_SERVER_PROTECT_PORTS: tuple[int, ...] = (8321,)
_API_TOKEN_ENV = "JIUWENBOX_API_TOKEN"
# Host session buses name sockets under /run and /tmp. The sandbox must not
# see them even when the mount table is also private.
_HOST_SESSION_ENV_KEYS = ("TMUX", "DBUS_SESSION_BUS_ADDRESS")
# The management listen URL is not a sandbox environment variable; the
# server process keeps its own. It is stripped with the session keys so a
# create-env or policy value cannot be restored by ``--setenv``.
_SANDBOX_HIDDEN_ENV_KEYS = (*_HOST_SESSION_ENV_KEYS, LISTEN_URI_ENV)
# Private tmpfs destinations. ``/var/run`` is listed after ``/run`` because
# on many hosts ``/var/run`` is a symlink to ``/run`` and the target has to
# exist before bubblewrap mounts over it.
_PRIVATE_RUNTIME_DIRS = ("/run", "/tmp", "/var/run")
_PROC_NET_UNIX = "/proc/net/unix"
# Host directories the sandbox replaces with a private tmpfs. A control
# socket has to live under one of these. ``/home`` is not mounted by the
# bundled policy. The rest of ``/var`` stays mounted, so a socket there
# stays reachable with connect().
_CONTROL_SOCKET_HIDDEN_ROOTS = (Path("/run"), Path("/tmp"))
_ROOT_WITHOUT_USER_NAMESPACE = "Sandbox cannot start as root while user namespaces are off."
_NO_CONTROL_SOCKET_PARENT = (
    "No host directory covered by the sandbox private tmpfs is available for the control socket."
)


def _apply_operator_network_mode(policy: SecurityPolicy) -> SecurityPolicy:
    """Force offline or guarded when this process was started with that switch.

    ``JIUWENBOX_NETWORK_MODE`` is the operator switch. Any other value leaves
    the policy file's mode unchanged, so host and isolated keep their setup.
    """
    raw = os.environ.get(_NETWORK_MODE_ENV, "").strip().lower()
    if raw == NetworkMode.OFFLINE.value:
        mode = NetworkMode.OFFLINE
    elif raw == NetworkMode.GUARDED.value:
        mode = NetworkMode.GUARDED
    else:
        return policy
    if policy.network.mode == mode:
        return policy
    return policy.model_copy(
        update={
            "network": policy.network.model_copy(update={"mode": mode}),
        }
    )


# Cached unshare(CLONE_NEWUSER) result for this process. None until probed.
_USER_NAMESPACE_WORKS: bool | None = None
_CLONE_NEWUSER = 0x10000000


def unprivileged_user_namespace_works() -> bool:
    """Whether a non-root process on this kernel can create a user namespace.

    The probe runs in a child so the server process itself stays in the host
    user namespace. Root skips the probe: turning user namespaces on would
    bypass the refusal to start the sandbox as host root. A kernel or
    AppArmor policy that rejects the probe leaves the sandbox on the host uid.
    """
    global _USER_NAMESPACE_WORKS
    if _USER_NAMESPACE_WORKS is not None:
        return _USER_NAMESPACE_WORKS
    _USER_NAMESPACE_WORKS = _probe_user_namespace()
    return _USER_NAMESPACE_WORKS


def _probe_user_namespace() -> bool:
    if sys.platform != "linux" or os.geteuid() == 0:
        return False
    fork = getattr(os, "fork", None)
    waitpid = getattr(os, "waitpid", None)
    if fork is None or waitpid is None:
        return False
    try:
        import ctypes
    except ImportError:
        return False
    pid = fork()
    if pid == 0:
        code = 1
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.unshare(_CLONE_NEWUSER) == 0:
                code = 0
        except Exception:
            code = 1
        os._exit(code)
    try:
        _pid, status = waitpid(pid, 0)
    except OSError:
        return False
    return os.waitstatus_to_exitcode(status) == 0


def _apply_user_namespace(policy: SecurityPolicy) -> SecurityPolicy:
    """Turn on ``namespace.user`` when this kernel allows it.

    The bundled policy leaves the flag off so a machine that rejects
    unprivileged user namespaces can still start. A successful probe maps
    the command into a user namespace, which drops host setuid and
    capability gains. It does not hide the caller's own files.
    """
    if policy.namespace.user or not unprivileged_user_namespace_works():
        return policy
    return policy.model_copy(
        update={"namespace": policy.namespace.model_copy(update={"user": True})}
    )


def _refuse_root_without_user_namespace(policy: SecurityPolicy) -> None:
    """Fail closed before bubblewrap when host root would keep every capability.

    With ``namespace.user`` false the sandbox stays in the host user
    namespace, so uid 0 keeps the full capability set. Dropping capabilities
    or switching to uid 65534 does not make that start safe.
    """
    if policy.namespace.user:
        return
    if os.geteuid() != 0:
        return
    raise RuntimeError(_ROOT_WITHOUT_USER_NAMESPACE)


def _sandbox_process_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """Build the environment passed into the sandbox bwrap/daemon process.

    Starts from the server process env (plus optional per-sandbox overrides),
    then strips ``JIUWENBOX_API_TOKEN`` so the management Bearer credential
    never becomes visible inside the sandbox. Host session-bus variables and
    the management listen URL are removed as well. The listen URL is not a
    sandbox environment variable; the server process keeps its own.
    ``_drop_host_session_env`` repeats the strip on the bwrap argv so an
    inherited value cannot survive ``--setenv``.
    """
    process_env = {**os.environ, **(extra or {})}
    process_env.pop(_API_TOKEN_ENV, None)
    for key in _SANDBOX_HIDDEN_ENV_KEYS:
        process_env.pop(key, None)
    return process_env


def _var_run_follows_private_run() -> bool:
    """Whether ``/var/run`` is a symlink onto ``/run``.

    The host bind of ``/var`` keeps that symlink. Once ``/run`` is a private
    tmpfs, ``/var/run`` already lands there. Mounting another tmpfs on the
    symlink fails with ``No such file or directory``.
    """
    path = Path("/var/run")
    if not path.is_symlink():
        return False
    try:
        target = path.resolve()
        run = Path("/run").resolve()
    except OSError:
        return False
    return target == run or target.is_relative_to(run)


def _cover_host_runtime_directories(config: BwrapConfig) -> None:
    """Hide host socket directories behind a private tmpfs.

    ``BwrapConfig.to_args`` emits ``tmpfs_mounts`` before child binds, so a
    tmpfs recorded there is covered again by ``bind_root_entries`` of ``/``.
    ``extra_args`` are emitted after those binds and after ``--remount-ro``.
    ``/run`` and ``/tmp`` are excluded from that bind, so they do not exist
    in the new root. bubblewrap mkdir's a ``--tmpfs`` target, and doing that
    only after ``--remount-ro`` fails with ``Can't mkdir /run: Read-only
    file system``. ``--dir`` creates ``/run`` while the new root is still
    writable. ``/tmp`` is on the policy read-only list, so its dir mount is
    emitted as an earlier tmpfs, which also creates the directory. The later
    ``--tmpfs`` then covers the host sockets.
    """
    for path in ("/run", "/tmp"):
        config.add_dir_mount(path)
    for path in _PRIVATE_RUNTIME_DIRS:
        if path == "/var/run" and _var_run_follows_private_run():
            continue
        config.extra_args.extend(("--tmpfs", path))


def _hidden_host_dirs(policy: SecurityPolicy) -> list[str]:
    """Real paths of the server home and the policy's existing hidden directories.

    The engine binds its own scripts and backing directories from inside the
    server home; those binds start below it and stay visible. A missing path
    hides nothing and is skipped. An existing path that is not a directory
    cannot take a tmpfs, and covering ``/`` would leave no sandbox, so either
    refuses the sandbox rather than leaving the path exposed.
    """
    found: list[str] = []
    for path in (str(JIUWENBOX_HOME), *policy.filesystem_policy.hidden_host_paths):
        real = os.path.realpath(path)
        if not os.path.exists(real):
            continue
        if not os.path.isdir(real) or real == "/":
            raise RuntimeError(f"Hidden host path {path!r} cannot be covered")
        if real not in found:
            found.append(real)
    return found


def _withheld_host_dirs(policy: SecurityPolicy) -> list[str]:
    """Real directories that ``bind_root_entries`` would show though their name is excluded.

    The exclusion matches entry names, so an excluded entry that is a
    symlink, like ``/home -> var/home`` on Fedora Silverblue and other
    ostree systems, still has its target shown by the entry that holds it
    (``/var``). This account's home is withheld wherever it lives, for the
    same reason. Only the enumerated root entries are covered there; the
    workspace and policy binds below one stay visible.
    """
    found: list[str] = []

    def add(path: str) -> None:
        real = os.path.realpath(path)
        if real != "/" and os.path.isdir(real) and real not in found:
            found.append(real)

    for spec in policy.filesystem_policy.bind_root_entries:
        try:
            children = sorted(Path(spec.host_root).iterdir(), key=lambda child: child.name)
        except OSError:
            continue
        for child in children:
            if child.is_symlink() and any(
                fnmatch.fnmatch(child.name, pattern) for pattern in spec.exclude
            ):
                add(str(child))
    add(str(_control_socket_user_home()))
    return found


def _host_unix_sockets() -> list[tuple[str, str]]:
    """``(socket inode, path)`` of each connectable pathname endpoint in this network namespace.

    A sandbox with its own network namespace cannot reach abstract sockets
    (``@name``), only the socket files its mounts show. A relative path
    cannot be placed and is left out, as is any socket bound in another
    network namespace: this table does not list them. A second name for a
    listed socket, a hard link or a bind mount of its directory elsewhere,
    is not found either: the table holds only the path it was bound at.
    """
    try:
        with open(_PROC_NET_UNIX, encoding="utf-8", errors="surrogateescape") as table:
            lines = table.read().splitlines()[1:]
    except OSError:
        logger.warning(
            "Cannot read %s; host sockets are not covered", _PROC_NET_UNIX, exc_info=True
        )
        return []
    found: list[tuple[str, str]] = []
    for line in lines:
        fields = line.split(None, 7)
        if len(fields) != 8 or not fields[7].startswith("/"):
            continue
        # /proc/net/unix also lists accepted connections under the listener's
        # pathname. They have fresh inodes but do not replace its socket file.
        # Stream/seqpacket endpoints accept new connections only with the
        # kernel's SO_ACCEPTCON flag; bound datagrams need no listen flag.
        if fields[4] in {"0001", "0005"} and fields[3] != "00010000":
            continue
        found.append((fields[6], fields[7]))
    return found


def _present_host_sockets() -> list[str]:
    """Real paths of the host sockets whose socket files exist now.

    A listed path with no socket file there, one unlinked while its socket
    still listens or bound in another mount namespace, cannot be connected
    to by name. Its cover would need bwrap to create the mount point, which
    fails in a read-only mount and keeps every sandbox from starting, and
    leaves an empty file behind in a writable one.
    """
    found: set[str] = set()
    for _inode, path in _host_unix_sockets():
        real = os.path.realpath(path)
        if _socket_identity(real) is not None:
            found.add(real)
    return sorted(found)


def _socket_identity(path: str) -> tuple[int, int, int] | None:
    """Device, inode and change time of the socket file at ``path``, or None when there is none.

    A freed inode number can be given to the next file. The change time
    usually distinguishes a replacement, but can also repeat within a
    filesystem clock tick; the guard additionally checks socket inodes.
    """
    try:
        result = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISSOCK(result.st_mode):
        return None
    return (result.st_dev, result.st_ino, result.st_ctime_ns)


@dataclass
class _SocketGuard:
    """The host sockets an offline or guarded sandbox could connect to.

    Its ``/dev/null`` covers are fixed when it starts. A socket bound later
    where the mounts show it, or a covered one replaced by a new file (an
    unlinked mount point detaches its cover), is reachable until the
    sandbox is replaced; :meth:`exposed` reports the first such socket.
    """

    view: MountView
    covered: dict[str, tuple[int, int, int] | None]
    covered_inodes: dict[str, frozenset[str]]
    unreachable: set[tuple[str, str]] = field(default_factory=set)

    @classmethod
    def covering(cls, view: MountView) -> _SocketGuard:
        covered = {path: _socket_identity(path) for path in view.covered_sockets}
        inodes: dict[str, set[str]] = {path: set() for path in covered}
        for inode, path in _host_unix_sockets():
            real = os.path.realpath(path)
            if real in inodes:
                inodes[real].add(inode)
        return cls(view, covered, {path: frozenset(values) for path, values in inodes.items()})

    def exposed(self, sockets: list[tuple[str, str]]) -> str | None:
        for entry in sockets:
            if entry in self.unreachable:
                continue
            path = os.path.realpath(entry[1])
            if path in self.covered:
                identity = _socket_identity(path)
                if identity is None:
                    continue
                # A file inode and its coarse-grained change time may both
                # be reused. The listening socket must still be one whose
                # identity was captured when this cover was prepared.
                if identity == self.covered[path] and entry[0] in self.covered_inodes[path]:
                    continue
                return path
            if not self.view.exposed_at(path):
                self.unreachable.add(entry)
                continue
            if _socket_identity(path) is not None:
                return path
        return None


def _reject_binds_onto_private_tmpfs(policy: SecurityPolicy) -> None:
    """Refuse a host bind whose sandbox path is ``/tmp``, ``/run`` or ``/var/run`` itself.

    The private tmpfs is mounted on that directory after every bind, so the
    host directory would be hidden and writes would never reach it. A bind
    below one of them is re-bound on top of the tmpfs and stays usable.
    """
    private = set(_PRIVATE_RUNTIME_DIRS)
    for mount in policy.filesystem_policy.bind_mounts:
        destination = posixpath.normpath(mount.sandbox_path)
        if destination in private:
            raise RuntimeError(
                f"Host path {mount.host_path!r} cannot be mounted at {destination}: the sandbox "
                f"replaces {destination} with a private directory; use a directory inside it"
            )


def _last_printable_line(text: str) -> str:
    """The last non-blank line of ``text`` with non-printable characters dropped."""
    for line in reversed(text.splitlines()):
        printable = "".join(char for char in line if char.isprintable()).strip()
        if printable:
            return printable
    return ""


def _rebind_under_private_tmpfs(config: BwrapConfig) -> None:
    """Restore binds that the private ``/tmp``, ``/run``, and ``/var/run`` hide.

    The late tmpfs covers host sockets. It also covers a workspace whose
    path is under one of those directories, so the command's working
    directory does not exist. Re-binding only the stricter paths leaves
    the tmpfs on the directory itself. A read-only cover nested inside
    the workspace is applied after the workspace bind.
    """
    roots: list[str] = []
    for path in _PRIVATE_RUNTIME_DIRS:
        if path == "/var/run" and _var_run_follows_private_run():
            continue
        roots.append(path.rstrip("/") or "/")

    def covered(destination: str) -> bool:
        normalized = destination.rstrip("/") or "/"
        return any(normalized.startswith(root + "/") for root in roots)

    ordered: list[tuple[str, str, str]] = [
        (src, dst, "--bind") for src, dst in config.rw_binds if covered(dst)
    ]
    ordered.extend((src, dst, "--ro-bind") for src, dst in config.ro_binds if covered(dst))
    ordered.sort(key=lambda item: (item[1].count("/"), item[2] == "--ro-bind"))
    for src, dst, flag in ordered:
        config.extra_args.extend((flag, src, dst))


def _drop_host_session_env(config: BwrapConfig) -> None:
    """Drop host session-bus variables and the management listen URL.

    ``extra_args`` are placed before ``--setenv``, so the keys are removed
    from ``config.env`` as well. Otherwise a later ``--setenv`` would put
    them back. The management listen URL is not a sandbox environment
    variable; the server process keeps its own.
    """
    for key in _SANDBOX_HIDDEN_ENV_KEYS:
        config.env.pop(key, None)
        config.extra_args.extend(("--unsetenv", key))


def _control_socket_user_home() -> Path:
    """Return the effective user's home directory without trusting ``$HOME``.

    Same lookup as ``jiuwenbox.server.workspace._effective_user_home``: the
    password database, then ``Path.home()`` when the account entry is missing
    (the Windows import stub raises ``KeyError``).
    """
    try:
        return Path(pwd.getpwuid(os.geteuid()).pw_dir)
    except KeyError:
        return Path.home()


def _resolved_path(path: Path) -> Path | None:
    try:
        return path.resolve()
    except OSError:
        return None


def _is_existing_directory(path: Path) -> bool:
    try:
        return path.is_dir()
    except OSError:
        return False


def _path_is_inside(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
    except ValueError:
        return False
    return True


def _covered_by_sandbox_tmpfs(path: Path) -> bool:
    """Whether a private sandbox tmpfs hides this host path.

    ``/run`` and ``/tmp`` are replaced inside the sandbox. ``XDG_RUNTIME_DIR``
    is used only when its real path is under one of those trees. A value
    under ``/var`` or the home directory stays reachable with ``connect()``.
    """
    for root in _CONTROL_SOCKET_HIDDEN_ROOTS:
        resolved = _resolved_path(root)
        if resolved is None:
            continue
        if path == resolved or _path_is_inside(path, resolved):
            return True
    return False


def _control_socket_parent_candidates() -> list[Path]:
    """Host directories a private sandbox tmpfs can hide, in preference order.

    ``/home`` is bind-mounted, so a socket there stays visible to ``connect()``.
    ``/run`` and ``/tmp`` are covered later by a private tmpfs. A candidate
    outside those trees is dropped by ``_select_control_socket_parent``.
    """
    candidates: list[Path] = []
    xdg_runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if xdg_runtime_dir:
        candidates.append(Path(xdg_runtime_dir))
    if sys.platform != "win32":
        candidates.append(Path("/run/user") / str(os.getuid()))
        candidates.append(Path("/tmp"))
        return candidates
    # The sandbox never runs on Windows. Tests import this module there.
    # The temp directory is only a candidate; selection still requires a
    # path under ``/run`` or ``/tmp``, so a real Windows call raises.
    candidates.append(Path(tempfile.gettempdir()))
    return candidates


def _select_control_socket_parent() -> Path:
    """Return the first usable control-socket parent.

    A candidate must already be a directory. Its real path must not sit
    inside the resolved home directory, and it must be under ``/run`` or
    ``/tmp`` so the sandbox's private tmpfs hides it. A symlink into the
    home directory, or into a bind-mounted tree such as ``/var``, does not
    win. There is no fallback under the home directory or the sandbox workspace.
    """
    home = _resolved_path(_control_socket_user_home())
    if home is None:
        raise RuntimeError(_NO_CONTROL_SOCKET_PARENT)
    for candidate in _control_socket_parent_candidates():
        resolved = _resolved_path(candidate)
        if resolved is None or not _is_existing_directory(resolved):
            continue
        if _path_is_inside(resolved, home) or not _covered_by_sandbox_tmpfs(resolved):
            continue
        return resolved
    raise RuntimeError(_NO_CONTROL_SOCKET_PARENT)


def _derive_protect_ports_from_listen() -> tuple[int, ...]:
    """Extract a TCP port from ``$JIUWENBOX_LISTEN`` for self-protection.

    Recognized shapes (matching ``launcher.parse_listen``):
        - ``http://host:port`` -> ``(port,)``
        - ``unix:///abs/path`` -> ``()`` (no TCP port to protect)

    Anything else (env unset, malformed) returns the historical default of
    ``(8321,)`` so existing operator workflows that never set
    ``JIUWENBOX_LISTEN`` (e.g. test harnesses that call ``ProcessRuntime``
    directly) keep their previous behavior.
    """
    uri = os.environ.get(LISTEN_URI_ENV, "")
    if not uri:
        return DEFAULT_SERVER_PROTECT_PORTS
    if uri.startswith("unix://"):
        return ()
    if uri.startswith("http://"):
        # ``http://0.0.0.0:8321`` -> ``("0.0.0.0", "8321")``. ``rsplit``
        # guards against IPv6 hosts like ``http://[::]:8321`` where ``:``
        # appears multiple times.
        host_port = uri[len("http://") :]
        try:
            _, port_str = host_port.rsplit(":", 1)
            port = int(port_str)
        except (ValueError, IndexError):
            return DEFAULT_SERVER_PROTECT_PORTS
        if 1 <= port <= 65535:
            return (port,)
    return DEFAULT_SERVER_PROTECT_PORTS


_SUPERVISOR_DIR = Path(__file__).resolve().parents[2] / "supervisor"
LANDLOCK_LAUNCHER_SOURCE = _SUPERVISOR_DIR / "landlock_launcher.py"
SANDBOX_DAEMON_SOURCE = _SUPERVISOR_DIR / "sandbox_daemon.py"
# Read the launcher and daemon source once at module load so we do not pay
# the I/O cost on every sandbox creation; bytes are immutable so sharing is
# safe across sandboxes.
_LANDLOCK_LAUNCHER_BYTES = LANDLOCK_LAUNCHER_SOURCE.read_bytes()
_SANDBOX_DAEMON_BYTES = SANDBOX_DAEMON_SOURCE.read_bytes()
PYTHON_EXECUTABLE = "python3"

# Python ForkServer fast path (transparent optimisation, default ON).
# Exec requests whose command is the simple ``python3 -c CODE``
# shape are marked ``python_fastpath: true`` in the daemon IPC payload (when
# the fast path is enabled, which it is unless ``JIUWENBOX_PYTHON_FASTPATH=0``
# opts out). The in-sandbox daemon routes those to a persistent ForkServer
# (see ``sandbox_daemon.py``) instead of spawning a fresh interpreter per
# call. The flag is inherited into the sandbox daemon via the bwrap process
# env, so both sides agree (``_python_fastpath_enabled`` here mirrors
# ``sandbox_daemon._fastpath_enabled``). This does not change the HTTP API or
# the default ``/exec`` path.
FASTPATH_ENV = "JIUWENBOX_PYTHON_FASTPATH"

# Global fast-path admission cap: at most this many sandboxes in a single
# server process may activate their worker pools. Once the cap is reached,
# further ``python3 -c`` requests are served by the normal ``/exec`` path.
# This bounds the machine-wide worst-case worker count (cap × per-sandbox
# cap) and the cold-start blast radius when many sandboxes start together.
FASTPATH_MAX_SANDBOXES_ENV = "JIUWENBOX_PYTHON_FASTPATH_MAX_SANDBOXES"
FASTPATH_DEFAULT_MAX_SANDBOXES = 50
# Mirrors ``sandbox_daemon`` so the server can decide whether a cgroup has
# room for the resident pool before it marks a request.
FASTPATH_WORKERS_ENV = "JIUWENBOX_PYTHON_FASTPATH_WORKERS"
FASTPATH_DEFAULT_WORKERS = 2
FASTPATH_MAX_WORKERS = 4
# Tasks already charged against ``pids.max`` before a user process can
# start: bwrap monitor, bwrap pid-1, the daemon's main thread, and the
# per-request handler thread. The fast path adds an idle-reaper thread
# at daemon startup, then one process per worker, then the user fork.
_FASTPATH_CGROUP_PIDS_BASE = 4
# Two warm interpreters plus the daemon do not fit under a small
# ``memory.max``; the OOM killer then takes the daemon and the client
# sees a closed IPC socket instead of the child's exit status.
_FASTPATH_MIN_MEMORY_BYTES = 128 * 1024 * 1024


def _cgroup_allows_fastpath(cgroup: CgroupPolicy) -> bool:
    """False when a resident worker pool would break this cgroup.

    The pool's reaper thread is started at daemon launch, before any
    request, so a tight ``pids.max`` is already exhausted by the time
    ``subprocess`` tries to spawn the user command. A tight
    ``memory.max`` cannot hold the extra interpreters; the OOM killer
    then takes the daemon and the client sees a closed IPC socket.
    """
    if cgroup.pids_max is not None:
        needed = _FASTPATH_CGROUP_PIDS_BASE + 1 + _fastpath_worker_count() + 1
        if cgroup.pids_max < needed:
            return False
    if cgroup.memory_max is not None and cgroup.memory_max < _FASTPATH_MIN_MEMORY_BYTES:
        return False
    return True


def _fastpath_worker_count() -> int:
    """Resident worker target, matching ``sandbox_daemon._fastpath_worker_count``."""
    raw = os.environ.get(FASTPATH_WORKERS_ENV)
    if raw:
        try:
            value = int(raw)
        except ValueError:
            value = 0
        if value >= 1:
            return min(value, FASTPATH_MAX_WORKERS)
    return FASTPATH_DEFAULT_WORKERS


def _fastpath_max_sandboxes() -> int:
    raw = os.environ.get(FASTPATH_MAX_SANDBOXES_ENV)
    if raw:
        try:
            value = int(raw)
        except ValueError:
            value = 0
        if value >= 1:
            return min(value, 1000)
    return FASTPATH_DEFAULT_MAX_SANDBOXES


def _python_fastpath_enabled() -> bool:
    """Whether the server marks exec requests as FastPath candidates.

    The fast path is a **transparent optimisation** and is ON by
    default. Mirrors ``sandbox_daemon._fastpath_enabled`` so both sides agree
    (the flag is inherited into the sandbox daemon via the bwrap env, so the
    two must read it identically):

    * unset  -> ON  (default-on; the user does nothing and still gets it)
    * ``"1"`` -> ON  (explicit enable, equivalent to the new default)
    * ``"0"`` -> OFF (explicit opt-out)
    * any other value -> OFF, fail-safe, with a warning.

    Default-on only marks simple ``python3 -c CODE`` candidates; everything
    else is served by the unchanged ``subprocess.Popen`` path, so the contract
    for non-candidates is unaffected.
    """
    raw = os.environ.get(FASTPATH_ENV)
    if raw is None or raw == "1":
        return True
    if raw == "0":
        return False
    logger.warning(
        "unrecognised %s=%r; expected '0' or '1'; defaulting fast path OFF",
        FASTPATH_ENV,
        raw,
    )
    return False


def _python_fastpath_candidate(command: list[str]) -> bool:
    """Whether ``command`` may be worth offering to the in-sandbox fast path.

    Narrow, explicit trigger only (applied solely when the feature flag is
    on); it is not a general auto-detector of arbitrary Python invocations.

    This is a cheap *pre-filter*, not the decision. The authoritative
    eligibility check runs inside the sandbox daemon (``_fastpath_plan``),
    which is the only side that can see the filesystem the script and its
    imports live on. Marking a request merely lets the daemon consider it;
    the daemon still falls back on anything it does not fully understand.

    Recognised shapes:
      * ``python|python3 -c CODE``                    (bare ``-c`` only)
      * ``python|python3 <script>.py [args]``          (direct script)
      * ``bash -lc|-c '<small payload>'``              (real EDPA wrapper)

    Only a *bare* ``-c`` right after the interpreter is offered: any
    interpreter flag (``-I``/``-S``/``-E``/``-u``/``-B``) changes ``sys.flags``
    or startup the warm worker cannot reproduce, so the daemon would reject it
    anyway -- skipping the candidate mark sends it straight to ``subprocess``.
    The daemon is still authoritative: for ``python -c`` it applies the
    interpreter-identity check (``python`` must resolve to the worker), and it
    re-checks the bare-``-c`` shape, so this pre-filter never causes a wrong
    conversion on its own.
    """
    if not command:
        return False
    head = command[0]
    if head in (PYTHON_EXECUTABLE, "python"):
        if len(command) < 2:
            return False
        # Bare ``-c`` right after the interpreter: offer to the daemon.
        if command[1] == "-c":
            return len(command) >= 3
        # Direct script form: first token after the interpreter is a .py file.
        return not command[1].startswith("-") and command[1].endswith(".py")
    if head == "bash" and len(command) == 3 and command[1] in ("-lc", "-c"):
        # Only bother the daemon when the payload mentions a Python
        # interpreter at all; the daemon does the strict recognition.
        payload = command[2]
        return "python" in payload and len(payload) <= 4096
    return False


# Per-sandbox control socket: box-server ``bind()``s a Unix socket in a host
# directory the sandbox replaces with a private tmpfs, never under the home
# directory (``/home`` is bind-mounted), then passes the listener fd into
# bubblewrap via ``subprocess.Popen(pass_fds=...)``. Bubblewrap forks twice
# (monitor → intermediate → user command) but the user command path never
# closes arbitrary inherited fds, and Python's ``pass_fds`` clears CLOEXEC,
# so the listener fd survives all the way to the daemon. The daemon recovers
# the fd number from ``LISTENER_FD_ENV`` and ``accept()``s on it. That
# directory has no path inside the sandbox, so user code spawned by the
# daemon cannot reach the listener (and the daemon's ``subprocess.Popen``
# calls run with ``close_fds=True`` so the inherited listener fd is not
# exposed to children either).
DAEMON_CONNECT_TIMEOUT_SECONDS = 2.0
DAEMON_SHUTDOWN_TIMEOUT_SECONDS = 3.0
DAEMON_STARTUP_GRACE_SECONDS = 0.3
DAEMON_MAX_RESPONSE_BYTES = 256 * 1024 * 1024
# Upper bound on how much of the daemon's spawn-time stdout/stderr we
# include in the ``RuntimeError`` raised when the supervisor exits before
# becoming ready. 16 KiB comfortably fits a Python traceback plus a few
# lines of bwrap/seccomp/landlock diagnostics, while keeping the resulting
# exception message bounded for callers that surface it over HTTP.
DAEMON_STARTUP_LOG_MAX_BYTES = 16 * 1024
# File ops (upload/download/list) are CPU-cheap on the daemon side - it
# is just an open/read/write or scandir call. Cap the IPC roundtrip at a
# short upper bound so a wedged daemon does not stall HTTP requests.
DAEMON_FILE_OP_TIMEOUT_SECONDS = 30.0
# How long the client keeps reading after the command timeout. Strictly
# longer than the daemon's post-kill drain (sandbox_daemon
# ``_POST_KILL_DRAIN_SECONDS``, 5s). The socket timer starts before the
# daemon's command timer, and grandchildren can hold stdout for that
# whole drain, so an equal cushion abandons the socket as the daemon
# sends exit 124 "Command timed out". Do not shrink this to match the
# drain; the drain stays 5s.
EXEC_IPC_READ_MARGIN_SECONDS = 10.0
# When the caller omits an exec timeout the daemon waits for the child
# with no deadline. Cap the IPC read at the common agent-core default
# (300s) plus the margin above so a wedged daemon cannot hang the request.
DEFAULT_EXEC_IPC_READ_TIMEOUT_SECONDS = 300.0 + EXEC_IPC_READ_MARGIN_SECONDS

# OS-level errors that mean the daemon is actually gone or its control
# socket is permanently broken. When we see one of these, ``_daemon_socket_ready``
# is flipped to ``False`` so subsequent calls take the slow legacy
# ``bash`` / ``python3`` fallback path instead of repeatedly re-trying a
# dead socket.
FATAL_DAEMON_ERRNOS: frozenset[int] = frozenset(
    (
        errno.ECONNREFUSED,  # nothing listening → daemon crashed
        errno.ECONNRESET,  # peer (daemon) closed mid-stream
        errno.ENOENT,  # listener path vanished
        errno.EPIPE,  # writing to a closed pipe/socket
        errno.ETIMEDOUT,  # daemon never responded → hung
        errno.EBADF,  # our fd was already closed → dead session
    ),
)

# OS-level errors that are *recoverable* - they describe a transient
# resource shortage on this specific call (host out of fds, fork queue
# full, signal interrupt, ...) but say nothing about whether the daemon
# itself is healthy. Reporting them to the caller as ``transport_failure``
# without flipping ``_daemon_socket_ready`` lets the next request try the
# fast path again. The earlier version of this fix lumped them into the
# fatal set, which caused a single ``EAGAIN`` / ``EBUSY`` / ``EINTR`` to
# permanently demote a sandbox to the bash+base64 path - sandbox-count=8
# regressed from ~217 ms back to ~919 ms because every later call paid the
# python cold-start tax.
RECOVERABLE_DAEMON_ERRNOS: frozenset[int] = frozenset(
    (
        errno.EAGAIN,
        errno.EMFILE,
        errno.ENFILE,
        errno.ENOMEM,
        errno.ENOBUFS,
        errno.EHOSTUNREACH,
        errno.ENETUNREACH,
        errno.EBUSY,
        errno.EINTR,
        # Some platforms expose ``EWOULDBLOCK`` as a distinct value from
        # ``EAGAIN``; on Linux they are equal so the frozenset deduplicates.
        errno.EWOULDBLOCK,
    ),
)


def _consume_abandoned_worker(worker: asyncio.Future[ExecResult | None]) -> None:
    """Retrieve a worker failure that cancel will never await.

    Closing the IPC socket wakes the worker. ``_run_daemon_exec`` turns
    that failure into a ``None`` result when the call was cancelled. If an
    exception still lands on this future after the awaiting task is gone,
    retrieving it here keeps it off the "never retrieved" log and out of
    the transport handlers that would mark the daemon unhealthy.
    """

    def _retrieve(done: asyncio.Future[ExecResult | None]) -> None:
        if done.cancelled():
            return
        done.exception()

    if worker.done():
        _retrieve(worker)
        return
    worker.add_done_callback(_retrieve)


class _ExecIpcSlot:
    """One exec call's daemon socket, closed when that call is cancelled.

    The worker publishes the connected socket under the lock. Cancel sets
    a flag and ``close()``s that socket (not ``SHUT_WR``) so the daemon
    sees a full disconnect and signal the process group of this command
    only. A connect that loses the race closes the new socket and does
    not send the command. Closing this socket does not mean the daemon
    itself failed.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sock: socket.socket | None = None
        self._cancelled = False

    def was_cancelled(self) -> bool:
        with self._lock:
            return self._cancelled

    def cancel_and_close(self) -> None:
        """Mark the call cancelled and fully close its socket, if connected."""
        with self._lock:
            self._cancelled = True
            sock = self._sock
            self._sock = None
        if sock is None:
            return
        # ``close()`` drops the fd the daemon polls, which is the full
        # disconnect (``POLLHUP``). It does not interrupt this process's
        # other thread blocked in ``recv``. ``SHUT_RDWR`` does: unlike
        # ``SHUT_WR``, which the daemon ignores, shutting both directions
        # is a hangup and wakes that read. Then ``close()``.
        with contextlib.suppress(OSError):
            sock.shutdown(socket.SHUT_RDWR)
        with contextlib.suppress(OSError):
            sock.close()

    def attach_or_close(self, sock: socket.socket) -> bool:
        """Publish ``sock`` unless cancel already won.

        Returns True when the caller may send the command. A lost race
        closes ``sock`` so the command is never started. A second close
        from the worker's ``finally`` is safe.
        """
        with self._lock:
            if not self._cancelled:
                self._sock = sock
                return True
        with contextlib.suppress(OSError):
            sock.close()
        return False

    def release(self) -> None:
        """Drop the socket reference without closing it.

        The worker closes the socket itself. Cancel may already have
        closed the same object.
        """
        with self._lock:
            self._sock = None


class _FdOwnerClaim:
    """Who closes a call's cgroup fds: the worker thread once it runs, else its cancel.

    A cancelled executor future whose work item had not started never runs
    it, so the worker cannot be the only closer. Each side claims before
    touching the fds; only the first claim owns them, so they are closed
    exactly once and never after their numbers could be reused.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._claimed = False

    def claim(self) -> bool:
        with self._lock:
            if self._claimed:
                return False
            self._claimed = True
            return True


@dataclasses.dataclass(frozen=True)
class _DaemonExecCall:
    """Inputs to one IPC ``exec`` request.

    Bundled into a single value object so the per-call worker thread
    only takes one positional argument (G.FNM.03 keeps the signature at
    or below five arguments).
    """

    socket_path: Path
    sandbox_id: str
    command: list[str]
    env: dict[str, str] | None
    env_remove: tuple[str, ...]
    env_remove_prefixes: tuple[str, ...]
    workdir: str | None
    stdin_bytes: bytes | None
    timeout: float | None
    ipc: _ExecIpcSlot
    cgroup_fds: tuple[int, ...] = ()
    fd_owner: _FdOwnerClaim = dataclasses.field(default_factory=_FdOwnerClaim)


@dataclasses.dataclass(frozen=True)
class _DaemonListDirCall:
    """Inputs to one IPC ``list_dir`` request (see ``_DaemonExecCall``)."""

    socket_path: Path
    sandbox_path: str
    recursive: bool
    max_depth: int | None
    include_files: bool
    include_dirs: bool


@dataclasses.dataclass(frozen=True)
class _DaemonBgExecCall:
    """Inputs to one IPC ``exec_background`` request."""

    socket_path: Path
    job_id: str
    command: list[str]
    env: dict[str, str] | None
    workdir: str | None
    stdin_bytes: bytes | None
    cgroup_fds: tuple[int, ...] = ()
    fd_owner: _FdOwnerClaim = dataclasses.field(default_factory=_FdOwnerClaim)


@dataclasses.dataclass(frozen=True)
class _DaemonBgStatusCall:
    """Inputs to one IPC ``bg_status`` request."""

    socket_path: Path
    job_id: str


@dataclasses.dataclass(frozen=True)
class _DaemonBgKillCall:
    """Inputs to one IPC ``bg_kill`` request."""

    socket_path: Path
    job_id: str
    signum: int


# Admission control for ``exec``. ``exec`` is the one operation that
# spawns a fresh ``python3`` (or other) child inside the sandbox, which
# is overwhelmingly CPU-bound (interpreter cold start + imports + user
# script). Allowing more concurrent ``exec`` calls than the box has
# usable CPUs causes classic throughput collapse: TLB churn, L3-cache
# eviction across competing python interpreters, and per-fork mmap_sem
# contention in the kernel. Empirically each unit of oversubscription
# beyond 1.0 multiplies per-call latency by roughly 2-3x because of
# this collapse, *not* by the linear factor a fully scheduler-friendly
# workload would predict.
#
# The ``JIUWENBOX_EXEC_CONCURRENCY`` env var lets operators tune the
# limit (e.g. set it lower than CPU count to leave headroom for the
# server, or set it to a very large number to disable throttling). When
# unset we use the cgroup-aware ``os.process_cpu_count()`` if available
# (Python 3.13+) and fall back to ``os.cpu_count()`` so containers with
# CPU quotas get the right value automatically.
EXEC_CONCURRENCY_ENV = "JIUWENBOX_EXEC_CONCURRENCY"

# ---------------------------------------------------------------------------
# Zombie reaper plumbing.
#
# Background: each sandbox lifecycle spawns one bwrap monitor process as a
# direct child of box-server. With ``--unshare-user`` (default in jiuwenbox)
# bwrap additionally clones a userns helper via ``CLONE_PARENT`` so the
# helper's parent is *also* box-server, not bwrap. When that helper finishes
# its short setup and exits, it becomes a zombie of box-server until somebody
# calls ``waitpid`` on it.
#
# Background jobs no longer spawn per-command bwrap processes; they are forked
# inside the sandbox daemon's PID namespace via daemon IPC.
#
# The fix is three-pronged:
# - ``prctl(PR_SET_CHILD_SUBREAPER, 1)`` so even when box-server isn't PID 1
#   of its namespace, any descendant orphan reparents to us instead of
#   escaping to the real init (which would silently mask the leak).
# - SIGCHLD-driven reaper installed via ``asyncio.loop.add_signal_handler``
#   for the fast (sub-millisecond) wake path. This is the preferred channel
#   on stock asyncio; uvloop, however, *refuses* SIGCHLD handlers
#   unconditionally (loop.pyx raises ``RuntimeError`` because uvloop reserves
#   it for its own libuv child watcher). Since uvicorn auto-selects uvloop
#   when the package is installed (the docker image does ship uvloop), we
#   cannot rely on this channel in production.
# - Periodic ``asyncio.Task`` fallback that polls every
#   ``ZOMBIE_REAPER_INTERVAL_ENV`` seconds (default 2.0). 2 s keeps the peak
#   ``<defunct>`` count tiny under realistic loads (bwrap spawn rate is
#   bounded by the exec admission semaphore) while costing essentially zero
#   CPU on an idle server.
#
# At startup we *try* the SIGCHLD path; if it raises, we silently degrade to
# the periodic task. ``register_zombie_reaper`` returns ``True`` as long as
# *either* path is active, so the lifespan hook doesn't need to know which.
PR_SET_CHILD_SUBREAPER = 36  # Linux prctl(2)
_subreaper_enabled: bool = False
ZOMBIE_REAPER_INTERVAL_ENV = "JIUWENBOX_ZOMBIE_REAPER_INTERVAL"
ZOMBIE_REAPER_DEFAULT_INTERVAL_SECONDS = 2.0


@dataclass
class BackgroundJob:
    job_id: str
    sandbox_id: str
    command: list[str]
    pid: int | None
    workdir: str | None
    started_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    finished_at: datetime | None = None
    exit_code: int | None = None
    stdout: str = ""
    stderr: str = ""


def _resolve_zombie_reaper_interval() -> float:
    """Return the periodic-reaper interval in seconds.

    Operators can tune via ``JIUWENBOX_ZOMBIE_REAPER_INTERVAL``. Invalid /
    non-positive values fall back to the default and emit a warning rather
    than crashing the server -- a misconfigured env var must never block
    box-server startup.
    """
    raw = os.environ.get(ZOMBIE_REAPER_INTERVAL_ENV)
    if not raw:
        return ZOMBIE_REAPER_DEFAULT_INTERVAL_SECONDS
    try:
        value = float(raw)
    except ValueError:
        logger.warning(
            "%s=%r is not a number; using default %.1fs",
            ZOMBIE_REAPER_INTERVAL_ENV,
            raw,
            ZOMBIE_REAPER_DEFAULT_INTERVAL_SECONDS,
        )
        return ZOMBIE_REAPER_DEFAULT_INTERVAL_SECONDS
    if value <= 0:
        logger.warning(
            "%s=%r must be positive; using default %.1fs",
            ZOMBIE_REAPER_INTERVAL_ENV,
            raw,
            ZOMBIE_REAPER_DEFAULT_INTERVAL_SECONDS,
        )
        return ZOMBIE_REAPER_DEFAULT_INTERVAL_SECONDS
    return value


def enable_child_subreaper() -> bool:
    """Make the current process a subreaper for its descendant tree.

    Idempotent and best-effort; logs (but does not raise) when prctl is
    unavailable (non-Linux) or denied. Returns ``True`` when the flag is
    active after the call. The flag persists for the lifetime of the
    process, so it is safe to call again on a hot reload.
    """
    global _subreaper_enabled
    if _subreaper_enabled:
        return True
    if not sys.platform.startswith("linux"):
        logger.debug("PR_SET_CHILD_SUBREAPER unavailable on %s", sys.platform)
        return False
    try:
        import ctypes

        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        ret = libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    except OSError as exc:
        logger.warning("PR_SET_CHILD_SUBREAPER prctl failed: %s", exc)
        return False
    except Exception:
        logger.warning("PR_SET_CHILD_SUBREAPER prctl raised", exc_info=True)
        return False
    if ret != 0:
        logger.warning(
            "PR_SET_CHILD_SUBREAPER prctl returned %d (errno=%d); box-server "
            "will not act as a subreaper, orphan bwrap helpers may escape "
            "to PID 1",
            ret,
            ctypes.get_errno(),
        )
        return False
    _subreaper_enabled = True
    logger.info(
        "PR_SET_CHILD_SUBREAPER enabled; orphan descendants will reparent "
        "to box-server (pid=%d) and be reaped by the SIGCHLD handler",
        os.getpid(),
    )
    return True


def _read_cgroup_cpu_quota() -> int | None:
    """Return the cgroup-imposed CPU count, or ``None`` if uncapped.

    On Python 3.11 (which the box-server image ships with) ``os.cpu_count()``
    on Linux returns the *host* CPU count, NOT the container's
    ``--cpus``/cgroup quota. That means a 4-CPU container running on a
    16-core host saw ``os.cpu_count() == 16``, which silently undid the
    exec admission semaphore: the limit became 16, all 8 sandboxes ran
    concurrently, throughput collapsed under 4x oversubscription, and
    sandbox-count=8 latency stayed pinned at ~900 ms instead of ~200 ms.
    Reading cgroup directly gives the actual scheduling budget.
    """
    # cgroup v2: ``/sys/fs/cgroup/cpu.max`` -> ``"<quota> <period>"`` or
    # ``"max <period>"`` if uncapped.
    try:
        with open("/sys/fs/cgroup/cpu.max", "r") as fh:
            raw = fh.read().strip()
    except OSError:
        raw = ""
    if raw:
        parts = raw.split()
        if len(parts) == 2 and parts[0] != "max":
            try:
                quota = int(parts[0])
                period = int(parts[1])
            except ValueError:
                quota = period = 0
            if quota > 0 and period > 0:
                cpus = max(1, round(quota / period))
                return cpus
        if parts and parts[0] == "max":
            return None
    # cgroup v1 fallback.
    try:
        with open("/sys/fs/cgroup/cpu/cpu.cfs_quota_us", "r") as fh:
            quota = int(fh.read().strip())
        with open("/sys/fs/cgroup/cpu/cpu.cfs_period_us", "r") as fh:
            period = int(fh.read().strip())
    except (OSError, ValueError):
        return None
    if quota <= 0 or period <= 0:
        return None
    return max(1, round(quota / period))


def _detect_default_exec_concurrency() -> int:
    """Detect how many parallel CPU-bound execs the host can actually run.

    Preference order (most to least authoritative for our purposes):
      1. cgroup CPU quota - exactly matches Docker's ``--cpus``.
      2. ``os.process_cpu_count()`` - Python 3.13+ cgroup-aware helper.
      3. ``os.sched_getaffinity(0)`` - Linux affinity mask, useful when
         the user pinned us via ``taskset``.
      4. ``os.cpu_count()`` - finally, the host's reported CPU count.
    """
    cgroup_cpus = _read_cgroup_cpu_quota()
    if cgroup_cpus is not None and cgroup_cpus >= 1:
        return cgroup_cpus

    process_cpu_count = getattr(os, "process_cpu_count", None)
    if callable(process_cpu_count):
        try:
            value = process_cpu_count()
        except (OSError, ValueError):
            value = None
        if value and value >= 1:
            return value

    sched_getaffinity = getattr(os, "sched_getaffinity", None)
    if callable(sched_getaffinity):
        try:
            mask = sched_getaffinity(0)
        except OSError:
            mask = None
        if mask:
            return len(mask)

    cpu_count = os.cpu_count()
    if cpu_count and cpu_count >= 1:
        return cpu_count
    return 1


def _resolve_exec_concurrency() -> int:
    raw = os.environ.get(EXEC_CONCURRENCY_ENV)
    if raw:
        try:
            value = int(raw)
        except ValueError:
            logger.warning(
                "Ignoring non-integer %s=%r; falling back to detected CPU count",
                EXEC_CONCURRENCY_ENV,
                raw,
            )
        else:
            if value >= 1:
                return value
            logger.warning(
                "Ignoring %s=%r (must be >= 1); falling back to detected CPU count",
                EXEC_CONCURRENCY_ENV,
                raw,
            )
    return _detect_default_exec_concurrency()


def _safe_close_fd(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        logger.debug("Failed to close fd %d", fd, exc_info=True)


def _close_cgroup_fds(fds: tuple[int, ...] | list[int]) -> None:
    """Close command-cgroup fds once. A second close of a reused number is not attempted."""
    for fd in fds:
        _safe_close_fd(fd)


def _summarize_command(command: list[str], max_length: int = 180) -> str:
    text = json.dumps(command, ensure_ascii=False)
    if len(text) <= max_length:
        return text
    return f"{text[:max_length]}... ({len(text)} chars)"


# A stopped process cannot fork, so freeze scans converge within a few
# rounds; the cap only bounds a tree that keeps changing anyway.
_TREE_FREEZE_ROUNDS = 20


def _process_tree(root_pid: int) -> list[int]:
    """Return ``root_pid`` and its live descendants, as host ``/proc`` shows them."""
    try:
        names = os.listdir("/proc")
    except OSError:
        return [root_pid]
    children: dict[int, list[int]] = {}
    for name in names:
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as fh:
                stat = fh.read()
        except OSError:
            continue
        # ``comm`` may hold spaces and parentheses; state and ppid follow its last ")".
        fields = stat[stat.rfind(b")") + 2 :].split()
        if len(fields) < 2 or fields[0] in (b"Z", b"X"):
            continue
        try:
            ppid = int(fields[1])
        except ValueError:
            continue
        children.setdefault(ppid, []).append(int(name))
    found = [root_pid]
    pending = [root_pid]
    while pending:
        for child in children.get(pending.pop(), ()):
            found.append(child)
            pending.append(child)
    return found


def _kill_sandbox_tree(root_pid: int) -> None:
    """SIGKILL a sandbox's bwrap process and every process under it.

    With a PID namespace, killing bwrap is enough: the kernel kills the
    whole namespace. Without one, a command the daemon started survives
    bwrap, so the tree is SIGSTOPped first, scan by scan until no new
    member shows up. A stopped process cannot fork and keeps its children,
    so none escapes to init between scans. The group kill covers
    ``root_pid`` when ``/proc`` cannot be read.
    """
    frozen: set[int] = set()
    for _ in range(_TREE_FREEZE_ROUNDS):
        new = [pid for pid in _process_tree(root_pid) if pid not in frozen]
        if not new:
            break
        for pid in new:
            frozen.add(pid)
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGSTOP)
    for pid in frozen:
        with contextlib.suppress(OSError):
            os.kill(pid, signal.SIGKILL)
    with contextlib.suppress(OSError):
        os.killpg(root_pid, signal.SIGKILL)


class ProcessRuntime(RuntimeAdapter):
    """Runtime that spawns supervisor as a local process.

    Sandbox stdout/stderr (both the daemon and any background ``exec``)
    is dropped at the kernel level via ``subprocess.DEVNULL``: the
    historical ``runtime.log`` files were removed in favour of the
    single structured ``audit.log`` written by :class:`AuditLogger`,
    which already carries truncated stdout/stderr per command. Anyone
    needing the raw byte stream should attach a debugger or run the
    container with ``-it``; we no longer persist it to disk.
    """

    def __init__(self) -> None:
        self._processes: dict[str, subprocess.Popen] = {}
        self._policy_paths: dict[str, Path] = {}
        self._runtime_policies: dict[str, SecurityPolicy] = {}
        self._policy_binds: dict[str, list[dict[str, str]]] = {}
        self._network_modes: dict[str, NetworkMode] = {}
        self._netns_names: dict[str, str] = {}
        self._uplink_handles: dict[str, network_module.UplinkHandle] = {}
        self._sandbox_ip_addresses: dict[str, str | None] = {}
        self._directory_roots: dict[str, Path] = {}
        self._file_roots: dict[str, Path] = {}
        self._launcher_dirs: dict[str, Path] = {}
        self._control_dirs: dict[str, Path] = {}
        self._daemon_socket_ready: dict[str, bool] = {}
        self._seccomp_bpf: dict[str, bytes] = {}
        self._landlock_payloads: dict[str, str] = {}
        self._background_processes: dict[str, dict[str, BackgroundJob]] = {}
        self._host_firewall_refcounts: dict[tuple[int, int], int] = {}
        self._sandbox_host_firewall_rules: dict[str, list[tuple[int, int]]] = {}
        self._cgroup_handles: dict[str, cgroup_module.CgroupHandle] = {}
        self._guarded_proxies: dict[str, GuardedProxy] = {}
        self._socket_guards: dict[str, _SocketGuard] = {}
        self._disk_stop = threading.Event()
        self._disk_thread: threading.Thread | None = None
        # Background commands only. Foreground cgroups live on the exec call
        # and are released when that call ends, so one stop cannot kill
        # another command or the supervisor child.
        self._command_cgroups: dict[tuple[str, str], cgroup_module.CommandCgroup] = {}
        # Admission-control semaphore for ``exec``. Lazy-initialized in
        # ``_ensure_exec_semaphore`` because ``asyncio.Semaphore`` binds to
        # the running loop on first use, and ``ProcessRuntime`` is built
        # outside the asyncio loop in some startup paths (CLI, tests).
        self._exec_concurrency_limit: int = _resolve_exec_concurrency()
        self._exec_semaphore: asyncio.Semaphore | None = None
        # Global fast-path admission: bounds how many sandboxes in this
        # process may activate their worker pools (see ``_fastpath_admit``).
        # Released on sandbox delete via ``cleanup``.
        self._fastpath_activated: set[str] = set()
        self._fastpath_admit_lock = threading.Lock()
        self._fastpath_max_sandboxes = _fastpath_max_sandboxes()
        # Zombie reaper plumbing. Plumbed in via ``register_zombie_reaper``
        # once an event loop is available (lifespan startup); we cannot
        # install a signal handler / create a Task before the loop exists.
        # ``_sigchld_loop`` is the loop the SIGCHLD handler is bound to
        # (None when the SIGCHLD fast path is unavailable, e.g. under
        # uvloop). ``_reaper_task`` is the periodic asyncio.Task that
        # always runs as the universal fallback. They are not mutually
        # exclusive on purpose: even when SIGCHLD works, the periodic task
        # serves as a backstop in case a signal is missed during a busy
        # loop iteration.
        self._sigchld_loop: asyncio.AbstractEventLoop | None = None
        self._reaper_task: asyncio.Task[None] | None = None
        self._reaper_loop: asyncio.AbstractEventLoop | None = None
        self._zombie_reaper_interval: float = _resolve_zombie_reaper_interval()
        logger.info(
            "ProcessRuntime exec concurrency limit = %d "
            "(override via %s; cgroup_cpus=%s, os.cpu_count=%s, "
            "sched_affinity=%s)",
            self._exec_concurrency_limit,
            EXEC_CONCURRENCY_ENV,
            _read_cgroup_cpu_quota(),
            os.cpu_count(),
            len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else None,
        )

    @staticmethod
    def _load_policy(policy_path: Path) -> SecurityPolicy:
        with open(policy_path) as f:
            data = yaml.safe_load(f)
        return SecurityPolicy.model_validate(data)

    def _ensure_launcher_dir(self, sandbox_id: str) -> Path:
        """Create a per-sandbox host directory holding the launcher scripts.

        The directory is reused across all ``exec`` calls for the sandbox so we
        do not pay the ``tempfile.TemporaryDirectory`` + file-write cost on the
        hot path. The directory is removed in :meth:`cleanup`.
        """
        existing = self._launcher_dirs.get(sandbox_id)
        if existing is not None and existing.exists():
            return existing

        sandbox_root = self._sandbox_root()
        sandbox_root.mkdir(parents=True, exist_ok=True)
        launcher_dir = Path(
            tempfile.mkdtemp(
                prefix=f"{sandbox_id}-launcher-",
                dir=sandbox_root,
            )
        )
        launcher_dst = launcher_dir / "landlock-launcher.py"
        daemon_dst = launcher_dir / "sandbox-daemon.py"
        launcher_dst.write_bytes(_LANDLOCK_LAUNCHER_BYTES)
        daemon_dst.write_bytes(_SANDBOX_DAEMON_BYTES)
        os.chmod(launcher_dst, 0o644)
        os.chmod(daemon_dst, 0o644)
        self._launcher_dirs[sandbox_id] = launcher_dir
        return launcher_dir

    def _ensure_control_dir(self, sandbox_id: str) -> Path:
        """Return the per-sandbox host directory holding the control socket.

        The socket lives on a host directory that the sandbox replaces with
        a private tmpfs, and it is never under the home directory because
        ``/home`` is bind-mounted. The directory is mode 0700. Launcher
        scripts stay on the workspace root; cleanup removes this path.
        """
        existing = self._control_dirs.get(sandbox_id)
        if existing is not None and existing.exists():
            return existing

        parent = _select_control_socket_parent()
        control_dir = Path(
            tempfile.mkdtemp(
                prefix=f"{sandbox_id}-control-",
                dir=parent,
            )
        )
        try:
            os.chmod(control_dir, 0o700)
        except OSError:
            logger.debug(
                "Failed to chmod control dir %s; relying on default mode",
                control_dir,
                exc_info=True,
            )
        self._control_dirs[sandbox_id] = control_dir
        return control_dir

    def _background_jobs_for_sandbox(self, sandbox_id: str) -> dict[str, BackgroundJob]:
        return self._background_processes.setdefault(sandbox_id, {})

    def _apply_bg_status_response(
        self,
        job: BackgroundJob,
        response: dict[str, Any],
    ) -> None:
        if not response.get("ok"):
            return
        pid = response.get("pid")
        if isinstance(pid, int):
            job.pid = pid
        running = response.get("running")
        if not isinstance(running, bool):
            return
        if running:
            job.exit_code = None
            job.finished_at = None
            return
        # The leader has exited. Drop its cgroup so a setsid child cannot
        # keep the sandbox's access after the job is reported stopped.
        self._release_remembered_cgroup(job.sandbox_id, job.job_id)
        exit_code = response.get("exit_code")
        if exit_code is None or isinstance(exit_code, int):
            job.exit_code = exit_code
        if job.finished_at is None:
            job.finished_at = datetime.now(UTC)

    def _sync_background_job_blocking(
        self,
        sandbox_id: str,
        job: BackgroundJob,
    ) -> None:
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return
        try:
            response = self._bg_status_via_daemon_blocking(
                _DaemonBgStatusCall(socket_path=socket_path, job_id=job.job_id),
            )
        except (OSError, ValueError):
            # ``OSError`` already covers ``ConnectionError`` and ``socket.timeout`` (G.ERR.09).
            return
        self._apply_bg_status_response(job, response)

    def _job_status(self, job: BackgroundJob) -> BackgroundJobStatus:
        running = job.exit_code is None
        return BackgroundJobStatus(
            job_id=job.job_id,
            sandbox_id=job.sandbox_id,
            command=list(job.command),
            pid=job.pid,
            running=running,
            exit_code=job.exit_code,
            started_at=job.started_at,
            finished_at=job.finished_at,
            stdout=job.stdout,
            stderr=job.stderr,
            workdir=job.workdir,
        )

    def _job_summary(self, job: BackgroundJob) -> BackgroundJobSummary:
        running = job.exit_code is None
        return BackgroundJobSummary(
            job_id=job.job_id,
            pid=job.pid,
            command=list(job.command),
            running=running,
            exit_code=job.exit_code,
            started_at=job.started_at,
            finished_at=job.finished_at,
        )

    def _get_background_job_record(
        self,
        sandbox_id: str,
        job_id: str,
    ) -> BackgroundJob:
        job = self._background_jobs_for_sandbox(sandbox_id).get(job_id)
        if job is None:
            raise BackgroundJobNotFoundError(
                f"Background job '{job_id}' not found in sandbox '{sandbox_id}'",
            )
        return job

    def _control_socket_host_path(self, sandbox_id: str) -> Path | None:
        control_dir = self._control_dirs.get(sandbox_id)
        if control_dir is None:
            return None
        return control_dir / SANDBOX_CONTROL_SOCKET_NAME

    def _create_daemon_listener(
        self,
        sandbox_id: str,
        policy: SecurityPolicy,
    ) -> socket.socket:
        """Create the per-sandbox host listener socket the daemon will adopt.

        The fd is later handed to bubblewrap via
        ``subprocess.Popen(pass_fds=[fd])``. Bubblewrap's user command
        path (PID 2 inside the new pid namespace) never closes arbitrary
        inherited fds, so the listener flows naturally through bwrap →
        launcher → daemon. We mark the fd non-CLOEXEC so it survives every
        ``execve`` along that chain.
        """
        control_dir = self._ensure_control_dir(sandbox_id)
        socket_path = control_dir / SANDBOX_CONTROL_SOCKET_NAME
        try:
            socket_path.unlink()
        except FileNotFoundError:
            pass

        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            listener.bind(str(socket_path))
            try:
                # ``0o600`` keeps the listener reachable only by the
                # box-server uid (and root); daemon connects come from
                # outside the sandbox so the sandbox uid does not need
                # access to this path.
                os.chmod(socket_path, 0o600)
            except OSError:
                logger.debug(
                    "Failed to chmod listener socket %s; relying on umask",
                    socket_path,
                    exc_info=True,
                )
            # Restrict ownership tightly: the listener fd is what the daemon
            # uses, so file ownership only protects against in-host meddling.
            try:
                os.chown(socket_path, os.geteuid(), os.getegid())
            except OSError:
                pass
            listener.listen(64)
            # ``pass_fds`` already clears CLOEXEC on the listed fd before
            # exec'ing bwrap; calling ``set_inheritable`` makes the intent
            # explicit and survives even if the caller forgets to thread
            # the fd through ``pass_fds``.
            os.set_inheritable(listener.fileno(), True)
        except Exception:
            try:
                listener.close()
            except OSError:
                pass
            raise
        # Track per-sandbox so the policy-aware uid (used for chown of
        # other policy-managed paths) is consistent with what created the
        # socket; we do not actually need ``policy`` further here.
        _ = policy
        return listener

    def _ensure_seccomp_bpf(self, sandbox_id: str, policy: SecurityPolicy) -> bytes:
        bpf = self._seccomp_bpf.get(sandbox_id)
        if bpf is not None:
            return bpf
        bpf = build_seccomp_filter(policy.syscall)
        self._seccomp_bpf[sandbox_id] = bpf
        return bpf

    def _ensure_landlock_payload(self, sandbox_id: str, policy: SecurityPolicy) -> str:
        payload = self._landlock_payloads.get(sandbox_id)
        if payload is not None:
            return payload
        # The private tmpfs on /tmp is created after the policy's read-only
        # rule. Landlock unions rights, so a read-write rule for that exact
        # path allows create and write inside the tmpfs. The host /tmp is
        # not bind-mounted. A disabled Landlock policy is left unchanged.
        ruled = policy
        if policy.landlock.compatibility != "disabled":
            ruled = policy.model_copy(deep=True)
            read_write = ruled.filesystem_policy.read_write
            if "/tmp" not in read_write:
                read_write.append("/tmp")
        payload = encode_landlock_payload(ruled)
        self._landlock_payloads[sandbox_id] = payload
        return payload

    @staticmethod
    def _open_seccomp_fd_from_bytes(bpf: bytes) -> int:
        """Create an anonymous memfd preloaded with ``bpf`` for bwrap.

        Works from cached BPF bytes so the BPF program does not have to be
        re-assembled for every exec.
        """
        if not hasattr(os, "memfd_create"):
            raise RuntimeError("os.memfd_create is required for seccomp filters")
        fd = os.memfd_create("jiuwenbox-seccomp", getattr(os, "MFD_CLOEXEC", 0x0001))
        try:
            offset = 0
            while offset < len(bpf):
                offset += os.write(fd, bpf[offset:])
            os.lseek(fd, 0, os.SEEK_SET)
        except Exception:
            os.close(fd)
            raise
        return fd

    def _build_sandbox_bwrap_args(
        self,
        sandbox_id: str,
        policy: SecurityPolicy,
        command: list[str],
        *,
        workdir: str | None,
        sandbox_env: dict[str, str] | None,
        netns_attached: bool,
        seccomp_fd: int | None,
        listener_fd: int | None = None,
        sandbox_ip: str | None = None,
    ) -> list[str]:
        """Build a ready-to-spawn bwrap argv vector for ``command``.

        Caches populated during :meth:`create` (policy binds, launcher
        scripts, seccomp BPF, landlock payload) keep the per-call cost low.
        """
        _refuse_root_without_user_namespace(policy)
        config = BwrapConfig.from_policy(policy, list(command))
        if policy.network.mode in {NetworkMode.OFFLINE, NetworkMode.GUARDED}:
            # Isolated mode builds a named netns. Offline and guarded only
            # need the sandbox's own loopback, which ``--unshare-net``
            # provides without CAP_NET_ADMIN. ``from_policy`` sets this flag
            # only for isolated mode. Guarded reaches public hosts through
            # the proxy socket bound below, not through the host netns.
            config.unshare_net = True
        if policy.network.mode == NetworkMode.GUARDED:
            proxy = self._guarded_proxies.get(sandbox_id)
            if proxy is None or proxy.path is None:
                raise RuntimeError(f"Sandbox {sandbox_id} guarded proxy is not listening")
            config.env["JIUWENBOX_GUARDED_PROXY"] = "1"
            config.env["HTTP_PROXY"] = "http://127.0.0.1:3128"
            config.env["HTTPS_PROXY"] = "http://127.0.0.1:3128"
            config.env["http_proxy"] = "http://127.0.0.1:3128"
            config.env["https_proxy"] = "http://127.0.0.1:3128"
            config.env["NO_PROXY"] = ""
            config.env["no_proxy"] = ""
        process_uid = config.uid
        process_gid = config.gid
        if sandbox_env:
            config.env.update(sandbox_env)
        if workdir:
            config.workdir = workdir

        # When the runtime has joined the bwrap process to a pre-configured
        # named netns via ``ip netns exec``, bwrap must not unshare it again
        # otherwise the carefully prepared firewall rules become invisible.
        if policy.network.mode == NetworkMode.ISOLATED and netns_attached:
            config.unshare_net = False

        for entry in self._policy_binds.get(sandbox_id, []):
            config.rw_binds.append((entry["host_path"], entry["sandbox_path"]))

        launcher_dir = self._launcher_dirs.get(sandbox_id)
        landlock_enabled = policy.landlock.compatibility != "disabled"

        if launcher_dir is not None:
            daemon_path = launcher_dir / "sandbox-daemon.py"
            config.ro_binds.append(
                (str(daemon_path), SANDBOX_DAEMON_SANDBOX_PATH),
            )

        if listener_fd is not None:
            # The listener fd is delivered into the sandbox purely through
            # natural fd inheritance: box-server creates the listener with
            # CLOEXEC cleared, hands the fd to bubblewrap via
            # ``subprocess.Popen(pass_fds=[fd])``, and bubblewrap's user
            # command path (PID 2 of the new pid namespace) never calls
            # ``fdwalk`` to close arbitrary inherited descriptors, so the fd
            # survives the bwrap → launcher → daemon ``execve`` chain. The
            # daemon adopts it via ``LISTENER_FD_ENV`` and never reaches
            # into the filesystem for the IPC endpoint, which means
            # Landlock can stay locked down.
            config.env[LISTENER_FD_ENV] = str(listener_fd)

        apply_sandbox_ip_env(config.env, sandbox_ip)
        # The daemon starts its fast-path reaper thread at launch, before
        # any request is marked. A per-request flag cannot reclaim that
        # thread, so a cgroup that cannot spare the pool must turn the
        # feature off for this sandbox.
        if not _cgroup_allows_fastpath(policy.cgroup):
            config.env[FASTPATH_ENV] = "0"

        if launcher_dir is not None and landlock_enabled:
            launcher_path = launcher_dir / "landlock-launcher.py"
            # ``SANDBOX_RESERVED_DIR`` is created as a fresh tmpfs by bwrap
            # so we can ``--ro-bind`` the trusted scripts on top of it.
            # ``PolicyEngine`` rejects any user policy that references this
            # subtree, which prevents the launcher / daemon mount from
            # colliding with a user-supplied ``bind_mount`` or being
            # accidentally exposed to user code via the Landlock allowlist.
            config.add_dir_mount(SANDBOX_RESERVED_DIR)
            config.ro_binds.append((str(launcher_path), SANDBOX_LAUNCHER_PATH))
            payload = self._ensure_landlock_payload(sandbox_id, policy)
            # ``-S`` skips ``import site`` so the launcher does not pay for
            # building the global ``sys.path`` table; the launcher is
            # stdlib-only.
            #
            # For the per-sandbox daemon we use the launcher's
            # ``--daemon`` mode: the launcher pre-reads the daemon
            # script, applies Landlock, and then runs the daemon code in
            # the same Python process via ``compile``/``exec``. There is
            # no second ``execve`` after Landlock is locked in, which
            # means the daemon (and every ``fork+exec`` it does for IPC
            # requests) inherits Landlock without the daemon script's
            # on-disk path needing to remain reachable. That lets us
            # keep ``/run`` outside the Landlock allowlist so user code
            # cannot read the launcher / daemon scripts at runtime.
            config.command = [
                PYTHON_EXECUTABLE,
                "-S",
                SANDBOX_LAUNCHER_PATH,
                payload,
                "--daemon",
                SANDBOX_DAEMON_SANDBOX_PATH,
            ]

        config.seccomp_fd = seccomp_fd
        _reject_binds_onto_private_tmpfs(policy)
        _cover_host_runtime_directories(config)
        _rebind_under_private_tmpfs(config)
        # The command cgroup is not mounted. The host passes only that
        # command's cgroup.procs fd on the exec request.
        if policy.network.mode == NetworkMode.GUARDED:
            proxy = self._guarded_proxies.get(sandbox_id)
            if proxy is not None and proxy.path is not None:
                # After the private /run tmpfs, which would cover a socket
                # mounted earlier.
                config.extra_args.extend(("--bind", str(proxy.path), "/run/guarded-proxy.sock"))
        _drop_host_session_env(config)
        config.hidden_host_dirs = _hidden_host_dirs(policy)
        config.withheld_host_dirs = _withheld_host_dirs(policy)
        if self._needs_privdrop_for_process_identity(
            process_uid,
            use_user_namespace=policy.namespace.user,
        ):
            if process_uid is None or process_gid is None:
                raise RuntimeError(
                    "run_as_user/run_as_group could not be resolved for privilege drop",
                )
            config.command = self._wrap_command_with_privdrop(
                config.command,
                process_uid,
                process_gid,
            )
            logger.info(
                "Dropping sandbox command to host uid %d gid %d via Python",
                process_uid,
                process_gid,
            )
        restricted = policy.network.mode in {NetworkMode.OFFLINE, NetworkMode.GUARDED}
        if restricted:
            config.host_sockets = _present_host_sockets()
        argv, view = config.to_args_with_view()
        if restricted:
            self._socket_guards[sandbox_id] = _SocketGuard.covering(view)
        else:
            self._socket_guards.pop(sandbox_id, None)
        return argv

    def _get_netns_name(self, sandbox_id: str) -> str:
        return self._netns_names.setdefault(
            sandbox_id,
            network_module.netns_name_for_sandbox(sandbox_id),
        )

    def _ensure_named_netns(self, sandbox_id: str, policy: SecurityPolicy) -> str | None:
        # HOST and OFFLINE do not create a named netns, veth, or iptables
        # NAT. OFFLINE still unshares net inside bwrap.
        if policy.network.mode != NetworkMode.ISOLATED:
            return None

        old_uplink = self._uplink_handles.pop(sandbox_id, None)
        if old_uplink is not None:
            try:
                network_module.teardown_network_uplink(old_uplink)
            except Exception:
                logger.warning(
                    "Failed to teardown previous uplink for sandbox %s before rebuild",
                    sandbox_id,
                    exc_info=True,
                )

        namespace = self._get_netns_name(sandbox_id)
        if network_module.namespace_exists(namespace):
            network_module.delete_named_namespace(namespace)

        network_module.create_named_namespace(namespace)
        uplink_handle: network_module.UplinkHandle | None = None
        try:
            uplink_handle = network_module.setup_network_uplink(
                namespace,
                sandbox_id,
                policy.network.uplink,
                management_ports=self._server_protect_ports(),
            )
            network_module.setup_network_isolation(policy.network, namespace=namespace)
            self._uplink_handles[sandbox_id] = uplink_handle
        except Exception:
            if uplink_handle is not None:
                network_module.teardown_network_uplink(uplink_handle)
            try:
                network_module.delete_named_namespace(namespace)
            except Exception:
                logger.warning(
                    "Failed to rollback network namespace %s after setup error",
                    namespace,
                    exc_info=True,
                )
            raise

        return namespace

    @staticmethod
    def _directory_spec(directory: object) -> tuple[str, str | None]:
        if isinstance(directory, str):
            return directory, None
        return directory.path, getattr(directory, "permissions", None)

    @staticmethod
    def _file_spec(file: object) -> tuple[str, str | None]:
        if isinstance(file, str):
            return file, None
        return file.path, getattr(file, "permissions", None)

    @staticmethod
    def _host_entry_name(sandbox_path: str) -> str:
        encoded = base64.urlsafe_b64encode(sandbox_path.encode()).decode()
        return encoded.rstrip("=")

    @staticmethod
    def _sandbox_root() -> Path:
        return SANDBOX_WORKSPACE

    @staticmethod
    def _resolve_backing_identity(policy: SecurityPolicy) -> tuple[int, int]:
        if policy.namespace.user:
            # For unprivileged user namespaces, the server uid is mapped to the
            # sandbox uid, so keeping the backing directory owned by the current
            # process is the writable choice. When the server runs as root, bwrap
            # can drop to the requested sandbox uid; root-owned 0755 directories
            # would then reject writes such as uploads under /home.
            if os.geteuid() != 0:
                return os.getuid(), os.getgid()
        elif os.geteuid() == 0:
            # Host root, user namespace off, a nobody drop cannot write the workspace bind.
            return os.geteuid(), os.getegid()

        try:
            uid = pwd.getpwnam(policy.process.run_as_user).pw_uid
        except KeyError:
            uid = 65534
        try:
            gid = grp.getgrnam(policy.process.run_as_group).gr_gid
        except KeyError:
            gid = 65534
        return uid, gid

    @staticmethod
    def _resolve_process_uid(policy: SecurityPolicy) -> int:
        if not policy.namespace.user and os.geteuid() == 0:
            # Host root, user namespace off, a nobody drop cannot write the workspace bind.
            return os.geteuid()
        try:
            return pwd.getpwnam(policy.process.run_as_user).pw_uid
        except KeyError:
            return 65534

    @classmethod
    def _host_firewall_uids(cls, policy: SecurityPolicy) -> list[int]:
        uids = [cls._resolve_process_uid(policy)]
        current_uid = os.geteuid()
        if policy.namespace.user and current_uid == 0 and current_uid not in uids:
            uids.append(current_uid)
        return uids

    @staticmethod
    def _server_protect_ports() -> list[int]:
        raw_ports = os.environ.get(SERVER_PROTECT_PORTS_ENV)
        if raw_ports is None:
            # No explicit override: track whatever port uvicorn actually
            # bound. ``launcher.main`` always writes the resolved listen
            # URI back to ``$JIUWENBOX_LISTEN`` (see launcher.py:234) so
            # this stays consistent even when the operator passed
            # ``--listen http://0.0.0.0:18321``.
            return list(_derive_protect_ports_from_listen())
        if not raw_ports.strip():
            return []

        ports: list[int] = []
        for raw_port in raw_ports.split(","):
            raw_port = raw_port.strip()
            if not raw_port:
                continue
            try:
                port = int(raw_port)
            except ValueError:
                logger.warning(
                    "Ignoring invalid %s entry: %s",
                    SERVER_PROTECT_PORTS_ENV,
                    raw_port,
                )
                continue
            if 1 <= port <= 65535 and port not in ports:
                ports.append(port)
            else:
                logger.warning(
                    "Ignoring out-of-range %s entry: %s",
                    SERVER_PROTECT_PORTS_ENV,
                    raw_port,
                )
        return ports

    @staticmethod
    def _host_firewall_insert_args(uid: int, port: int) -> list[str]:
        return [
            "-I",
            "OUTPUT",
            "1",
            "-p",
            "tcp",
            "-m",
            "owner",
            "--uid-owner",
            str(uid),
            "--dport",
            str(port),
            "-j",
            "REJECT",
        ]

    @staticmethod
    def _host_firewall_delete_args(uid: int, port: int) -> list[str]:
        return [
            "-D",
            "OUTPUT",
            "-p",
            "tcp",
            "-m",
            "owner",
            "--uid-owner",
            str(uid),
            "--dport",
            str(port),
            "-j",
            "REJECT",
        ]

    def _install_host_firewall_rule(self, uid: int, port: int) -> tuple[int, int]:
        key = (uid, port)
        current_count = self._host_firewall_refcounts.get(key, 0)
        if current_count == 0:
            network_module.run_iptables(
                self._host_firewall_insert_args(uid, port),
                ip_version=4,
            )
            logger.info(
                "Blocked sandbox uid %d from connecting to box-server port %d",
                uid,
                port,
            )
        self._host_firewall_refcounts[key] = current_count + 1
        return key

    def _remove_host_firewall_rule(self, uid: int, port: int) -> None:
        key = (uid, port)
        current_count = self._host_firewall_refcounts.get(key, 0)
        if current_count <= 1:
            self._host_firewall_refcounts.pop(key, None)
            try:
                network_module.run_iptables(
                    self._host_firewall_delete_args(uid, port),
                    ip_version=4,
                )
            except Exception:
                logger.warning(
                    "Failed to remove sandbox uid %d box-server port %d block rule",
                    uid,
                    port,
                    exc_info=True,
                )
            return
        self._host_firewall_refcounts[key] = current_count - 1

    def _install_sandbox_host_firewall_rules(
        self,
        sandbox_id: str,
        policy: SecurityPolicy,
    ) -> None:
        if policy.network.mode != NetworkMode.HOST:
            return

        if not network_module.policy_has_network_rules(policy.network):
            # The operator declared ``mode: host`` and did not list any
            # egress/ingress entries, so they have explicitly opted out of
            # all network restrictions. Skip the implicit iptables-based
            # box-server self-protection in that case: it lets jiuwenbox
            # run on hosts that do not ship ``iptables`` / ``iptables-nft``
            # at all, matching the behavior promised by the policy.
            logger.debug(
                "Skipping host firewall install for sandbox %s "
                "(policy declares no egress/ingress rules)",
                sandbox_id,
            )
            return

        ports = self._server_protect_ports()
        if not ports:
            # ``JIUWENBOX_SERVER_PROTECT_PORTS=""`` lets operators turn the
            # default off explicitly. Debug-only breadcrumb (info-level would
            # spam production logs under heavy sandbox churn).
            logger.debug(
                "Skipping host firewall install for sandbox %s "
                "(%s set to empty; mode=host has no host-level uid blocks)",
                sandbox_id,
                SERVER_PROTECT_PORTS_ENV,
            )
            return

        installed: list[tuple[int, int]] = []
        try:
            for uid in self._host_firewall_uids(policy):
                for port in ports:
                    installed.append(self._install_host_firewall_rule(uid, port))
        except network_module.NetworkSetupError as exc:
            # Most common cause: jiuwenbox runs unprivileged so ``iptables``
            # returns ``Permission denied (you must be root)``. Roll back any
            # partial install but DO NOT raise - the deployment explicitly
            # chose to run without root, and the alternative (failing sandbox
            # creation) would make even fully-local-only policies unusable.
            for installed_uid, installed_port in reversed(installed):
                self._remove_host_firewall_rule(installed_uid, installed_port)
            logger.warning(
                "Skipping host firewall install for sandbox %s; the "
                "box-server's port(s) %s remain reachable from the sandbox "
                "host netns (iptables unavailable: %s). Re-run jiuwenbox "
                "with sufficient privileges or set %s='' to silence this "
                "warning.",
                sandbox_id,
                ports,
                exc,
                SERVER_PROTECT_PORTS_ENV,
            )
            return
        except Exception:
            for installed_uid, installed_port in reversed(installed):
                self._remove_host_firewall_rule(installed_uid, installed_port)
            raise
        self._sandbox_host_firewall_rules[sandbox_id] = installed

    def _remove_sandbox_host_firewall_rules(self, sandbox_id: str) -> None:
        for uid, port in reversed(self._sandbox_host_firewall_rules.pop(sandbox_id, [])):
            self._remove_host_firewall_rule(uid, port)

    @staticmethod
    def _apply_path_ownership(path: Path, uid: int, gid: int) -> bool:
        try:
            os.chown(path, uid, gid)
            return True
        except PermissionError:
            logger.warning(
                "Failed to chown policy path %s to %d:%d; keeping current owner",
                path,
                uid,
                gid,
            )
            return False

    @staticmethod
    def _apply_path_permissions(path: Path, permissions: str | None) -> None:
        if permissions is None:
            return
        os.chmod(path, int(permissions, 8))

    @staticmethod
    def _needs_userns_write_fallback(
        policy: SecurityPolicy,
        uid: int,
        permissions: str | None,
    ) -> bool:
        if os.geteuid() != 0 or not policy.namespace.user or uid == 0:
            return False
        if permissions is None:
            return True
        mode = int(permissions, 8)
        return bool(mode & 0o200) and (mode & 0o005) == 0o005 and not bool(mode & 0o002)

    @staticmethod
    def _needs_userns_owner_access_fallback(
        policy: SecurityPolicy,
        uid: int,
    ) -> bool:
        return os.geteuid() == 0 and policy.namespace.user and uid != 0

    @staticmethod
    def _apply_userns_write_fallback(path: Path) -> None:
        mode = path.stat().st_mode & 0o777
        fallback_mode = mode | 0o003
        if fallback_mode == mode:
            return
        logger.warning(
            "Relaxing policy path %s permissions from %s to %s because "
            "root-run user namespaces cannot map the sandbox uid onto the "
            "bind-mounted backing path owner",
            path,
            oct(mode),
            oct(fallback_mode),
        )
        os.chmod(path, fallback_mode)

    @staticmethod
    def _apply_userns_file_access_fallback(path: Path) -> None:
        mode = path.stat().st_mode & 0o777
        owner_bits = (mode & 0o700) >> 6
        fallback_mode = mode | owner_bits
        if fallback_mode == mode:
            return
        logger.warning(
            "Relaxing policy file %s permissions from %s to %s because "
            "root-run user namespaces cannot preserve owner-only file access",
            path,
            oct(mode),
            oct(fallback_mode),
        )
        os.chmod(path, fallback_mode)

    @staticmethod
    def _ensure_writable_when_chown_unavailable(path: Path, owner_applied: bool) -> None:
        if owner_applied:
            return

        if path.stat().st_uid == os.getuid():
            return

        mode = path.stat().st_mode & 0o777
        if mode & 0o005 and not mode & 0o002:
            fallback_mode = mode | 0o002
            logger.warning(
                "Relaxing policy path %s permissions from %s to %s because chown failed",
                path,
                oct(mode),
                oct(fallback_mode),
            )
            os.chmod(path, fallback_mode)

    @staticmethod
    def _needs_privdrop_for_process_identity(
        uid: int | None,
        *,
        use_user_namespace: bool,
    ) -> bool:
        """Whether to drop to the host uid before running the sandbox command.

        When ``namespace.user`` is enabled, bubblewrap already applies
        ``--uid`` / ``--gid`` together with ``--unshare-user``.

        Privilege drop is only needed when the server runs as root *and* the
        sandbox reuses the host user namespace (``namespace.user: false``).
        """
        if use_user_namespace:
            return False
        return os.geteuid() == 0 and uid is not None and uid != 0

    @staticmethod
    def _wrap_command_with_privdrop(
        command: list[str],
        uid: int,
        gid: int,
    ) -> list[str]:
        """Wrap ``command`` in a short Python helper that drops uid/gid.

        Uses stdlib ``os.setuid`` / ``os.setgid`` so jiuwenbox does not depend
        on the external ``setpriv(1)`` binary from util-linux.
        """
        encoded_command = json.dumps(command)
        script = "; ".join(
            [
                "import json, os",
                f"uid, gid = {uid}, {gid}",
                f"cmd = json.loads({encoded_command!r})",
                "exec('try:\\n os.setgroups([])\\nexcept OSError:\\n pass', globals())",
                "os.setgid(gid)",
                "os.setuid(uid)",
                "os.execvp(cmd[0], cmd)",
            ]
        )
        return [PYTHON_EXECUTABLE, "-S", "-c", script]

    def _ensure_policy_directories(
        self,
        sandbox_id: str,
        policy: SecurityPolicy,
    ) -> list[dict[str, str]]:
        directories = policy.filesystem_policy.directories
        if not directories:
            return []

        sandbox_root = self._sandbox_root()
        sandbox_root.mkdir(parents=True, exist_ok=True)
        directory_root = self._directory_roots.get(sandbox_id)
        if directory_root is None:
            directory_root = Path(
                tempfile.mkdtemp(
                    prefix=f"{sandbox_id}-dirs-",
                    dir=sandbox_root,
                )
            )
            self._directory_roots[sandbox_id] = directory_root
        else:
            directory_root.mkdir(parents=True, exist_ok=True)

        uid, gid = self._resolve_backing_identity(policy)
        binds: list[dict[str, str]] = []
        for directory in directories:
            sandbox_path, permissions = self._directory_spec(directory)
            host_path = directory_root / self._host_entry_name(sandbox_path)
            host_path.mkdir(parents=True, exist_ok=True)
            owner_applied = self._apply_path_ownership(host_path, uid, gid)
            self._apply_path_permissions(host_path, permissions)
            if self._needs_userns_write_fallback(policy, uid, permissions):
                self._apply_userns_write_fallback(host_path)
            self._ensure_writable_when_chown_unavailable(host_path, owner_applied)
            binds.append(
                {
                    "host_path": str(host_path),
                    "sandbox_path": sandbox_path,
                }
            )
        return binds

    def _ensure_policy_files(
        self,
        sandbox_id: str,
        policy: SecurityPolicy,
    ) -> list[dict[str, str]]:
        files = policy.filesystem_policy.files
        if not files:
            return []

        sandbox_root = self._sandbox_root()
        sandbox_root.mkdir(parents=True, exist_ok=True)
        file_root = self._file_roots.get(sandbox_id)
        if file_root is None:
            file_root = Path(
                tempfile.mkdtemp(
                    prefix=f"{sandbox_id}-files-",
                    dir=sandbox_root,
                )
            )
            self._file_roots[sandbox_id] = file_root
        else:
            file_root.mkdir(parents=True, exist_ok=True)

        uid, gid = self._resolve_backing_identity(policy)
        binds: list[dict[str, str]] = []
        for file in files:
            sandbox_path, permissions = self._file_spec(file)
            host_path = file_root / self._host_entry_name(sandbox_path)
            host_path.parent.mkdir(parents=True, exist_ok=True)
            host_path.touch(exist_ok=True)
            owner_applied = self._apply_path_ownership(host_path, uid, gid)
            self._apply_path_permissions(host_path, permissions)
            if self._needs_userns_owner_access_fallback(policy, uid):
                self._apply_userns_file_access_fallback(host_path)
            if self._needs_userns_write_fallback(policy, uid, permissions):
                self._apply_userns_write_fallback(host_path)
            self._ensure_writable_when_chown_unavailable(host_path, owner_applied)
            binds.append(
                {
                    "host_path": str(host_path),
                    "sandbox_path": sandbox_path,
                }
            )
        return binds

    @staticmethod
    def _wrap_command_in_namespace(command: list[str], namespace: str | None) -> list[str]:
        if not namespace:
            return command
        return [network_module.IP_BINARY, "netns", "exec", namespace, *command]

    def _policy_for_sandbox(self, sandbox_id: str, policy_path: Path) -> SecurityPolicy:
        policy = self._runtime_policies.get(sandbox_id)
        if policy is None:
            policy = self._load_policy(policy_path)
            self._runtime_policies[sandbox_id] = policy
            self._network_modes[sandbox_id] = policy.network.mode
        return policy

    def _policy_binds_for_sandbox(
        self,
        sandbox_id: str,
        policy: SecurityPolicy,
    ) -> list[dict[str, str]]:
        policy_binds = self._policy_binds.get(sandbox_id)
        if policy_binds is None:
            directory_binds = self._ensure_policy_directories(sandbox_id, policy)
            file_binds = self._ensure_policy_files(sandbox_id, policy)
            policy_binds = [*directory_binds, *file_binds]
            self._policy_binds[sandbox_id] = policy_binds
        return policy_binds

    def _reap_background_processes(self, sandbox_id: str) -> None:
        for job in self._background_jobs_for_sandbox(sandbox_id).values():
            self._sync_background_job_blocking(sandbox_id, job)

    # ------------------------------------------------------------------
    # SIGCHLD-driven zombie reaper.
    #
    # The reaper has two responsibilities:
    #   1. Poll every tracked ``Popen`` (sandbox daemon monitor) so its exit
    #      status is recorded promptly.
    #   2. Drain any residual zombie via ``os.waitpid(-1, WNOHANG)``.
    #      are bwrap-internal helpers (most importantly the ``--unshare-user``
    #      userns helper that is cloned with ``CLONE_PARENT`` and is therefore
    #      a direct child of box-server, *not* a child of the bwrap monitor)
    #      plus anything else that landed on us via ``PR_SET_CHILD_SUBREAPER``.
    #      We then look up the pid in our tracked-Popen map and, if found,
    #      back-fill ``proc.returncode`` so a later ``Popen.poll()``/``wait()``
    #      returns the actual exit status instead of taking the ``ECHILD``
    #      branch (which silently sets ``returncode = 0``).
    # ------------------------------------------------------------------
    def _iter_tracked_popens(self) -> list[subprocess.Popen]:
        """Snapshot of sandbox lifecycle ``Popen`` objects tracked by this runtime."""
        return list(self._processes.values())

    def _reap_zombies(self) -> None:
        """Reap every zombie child (tracked + orphan).

        Safe to call from the asyncio event-loop thread (which is where
        ``loop.add_signal_handler`` delivers SIGCHLD callbacks); not safe
        from a signal context outside asyncio because it allocates and
        logs, which Python signal handlers must avoid.
        """
        tracked_popens = self._iter_tracked_popens()
        tracked_pids: dict[int, subprocess.Popen] = {}
        for proc in tracked_popens:
            pid = proc.pid
            if pid is not None:
                tracked_pids[pid] = proc
            if proc.returncode is None:
                try:
                    proc.poll()
                except OSError:
                    logger.debug(
                        "Popen.poll() raised during reap",
                        exc_info=True,
                    )

        reaped_tracked: list[tuple[int, int]] = []
        reaped_orphans: list[int] = []
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            except OSError:
                logger.debug("waitpid(-1) raised during reap", exc_info=True)
                break
            if pid == 0:
                break
            proc = tracked_pids.get(pid)
            if proc is not None:
                # Race: ``Popen.poll()`` above did not catch this child
                # (it was still running then; it exited between the poll
                # and our ``waitpid(-1)``). Back-fill the returncode so
                # downstream ``stop()``/``is_running()`` see the real exit
                # status.
                if proc.returncode is None:
                    try:
                        proc.returncode = os.waitstatus_to_exitcode(status)
                    except ValueError:
                        # Stopped/continued status; ignore so a later
                        # ``Popen.wait()`` can resync properly.
                        logger.debug(
                            "waitstatus_to_exitcode rejected status %r for pid %d",
                            status,
                            pid,
                        )
                reaped_tracked.append((pid, status))
            else:
                reaped_orphans.append(pid)

        if reaped_orphans or reaped_tracked:
            logger.debug(
                "zombie reaper: tracked=%d orphans=%d",
                len(reaped_tracked),
                len(reaped_orphans),
            )

    def register_zombie_reaper(
        self,
        loop: asyncio.AbstractEventLoop | None = None,
    ) -> bool:
        """Install the zombie reaper on the given event loop.

        Tries the SIGCHLD ``add_signal_handler`` fast path first; on
        failure (most notably under uvloop, which uvicorn auto-selects
        when the package is installed) silently falls back to the
        periodic-Task reaper. Always starts the periodic Task as a
        backstop so a missed signal cannot strand zombies indefinitely.

        Returns ``True`` if *any* reaping channel is active. Idempotent
        on the same loop; replaces an existing registration when called
        with a different loop (only realistic in unit tests).
        """
        if loop is None:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                logger.warning(
                    "register_zombie_reaper called without a running loop;"
                    " zombie reaper not installed",
                )
                return False
        if self._reaper_loop is not None and self._reaper_loop is not loop:
            # Different loop -> tear down whatever we had on the old one
            # before re-installing here. Practically only fires in tests
            # that recreate event loops between cases.
            self.unregister_zombie_reaper(self._reaper_loop)

        sigchld_ok = self._install_sigchld_handler(loop)
        task_ok = self._install_periodic_reaper(loop)

        if not sigchld_ok and not task_ok:
            return False

        # Drain anything that piled up before the reaper was wired in.
        # Safe to call even when only one channel was installed.
        self._reap_zombies()
        logger.info(
            "zombie reaper active on loop %s (pid=%d, sigchld=%s, periodic=%.1fs)",
            id(loop),
            os.getpid(),
            "on" if sigchld_ok else "off",
            self._zombie_reaper_interval if task_ok else 0.0,
        )
        return True

    def unregister_zombie_reaper(
        self,
        loop: asyncio.AbstractEventLoop | None = None,
    ) -> None:
        """Tear down everything ``register_zombie_reaper`` set up.

        Runs one final synchronous reap before returning so the caller
        (lifespan shutdown) does not have to schedule another loop tick
        for the periodic Task's ``CancelledError`` final-pass to fire --
        by the time we are unregistered the event loop is typically
        winding down and the cancelled coroutine may not get another
        slot. A sync sweep here makes shutdown cleanup deterministic.
        """
        target = loop or self._reaper_loop or self._sigchld_loop
        if target is None:
            return
        if self._sigchld_loop is target:
            self._uninstall_sigchld_handler(target)
            self._sigchld_loop = None
        if self._reaper_loop is target:
            self._cancel_periodic_reaper()
            self._reaper_loop = None
        try:
            self._reap_zombies()
        except Exception:
            logger.debug(
                "final _reap_zombies pass raised during unregister",
                exc_info=True,
            )

    # ------------------------------------------------------------------
    # SIGCHLD fast path.
    # ------------------------------------------------------------------
    def _install_sigchld_handler(self, loop: asyncio.AbstractEventLoop) -> bool:
        if self._sigchld_loop is loop:
            return True
        try:
            loop.add_signal_handler(signal.SIGCHLD, self._reap_zombies)
        except (ValueError, RuntimeError) as exc:
            # ``RuntimeError`` covers uvloop's "SIGCHLD reserved" path
            # *and* ``NotImplementedError`` (the latter is a RuntimeError
            # subclass, raised by non-Unix selector loops). ``ValueError``
            # covers the "signal handlers must be set from the main
            # thread of the main interpreter" case. All of them are
            # benign here -- the periodic task picks up the slack.
            logger.info(
                "SIGCHLD fast-path reaper unavailable (%s); relying on periodic poll only",
                exc,
            )
            return False
        self._sigchld_loop = loop
        return True

    def _uninstall_sigchld_handler(
        self,
        loop: asyncio.AbstractEventLoop,
    ) -> None:
        try:
            loop.remove_signal_handler(signal.SIGCHLD)
        except (ValueError, RuntimeError) as exc:
            # All benign at unregister time:
            # - ``ValueError`` -> handler was never installed for that
            #   sig on this loop (already-cleaned state);
            # - ``RuntimeError`` (incl. ``NotImplementedError``) ->
            #   non-Unix loop or already-closed loop during shutdown.
            # Either way, nothing left to clean up; log at DEBUG so the
            # shutdown path stays quiet on the success case.
            logger.debug("remove_signal_handler(SIGCHLD) raised: %s", exc)

    # ------------------------------------------------------------------
    # Periodic asyncio.Task fallback / backstop.
    # ------------------------------------------------------------------
    async def _periodic_reaper_loop(self, interval: float) -> None:
        """Run ``_reap_zombies`` every ``interval`` seconds until cancelled.

        A single iteration's exception is logged and swallowed: the
        reaper is best-effort plumbing and a transient OSError (e.g.
        ``EINTR`` racing with shutdown) must not silently kill the loop
        and resurrect the leak we are trying to plug.
        """
        try:
            while True:
                await asyncio.sleep(interval)
                try:
                    self._reap_zombies()
                except Exception:
                    logger.exception(
                        "periodic zombie reaper iteration raised",
                    )
        except asyncio.CancelledError:
            # Drain one last time on shutdown so anything that died
            # between the previous tick and now is still cleaned up
            # before the event loop closes.
            try:
                self._reap_zombies()
            except Exception:
                logger.exception(
                    "periodic zombie reaper final pass raised",
                )
            raise

    def _install_periodic_reaper(
        self,
        loop: asyncio.AbstractEventLoop,
    ) -> bool:
        if self._reaper_task is not None and not self._reaper_task.done():
            if self._reaper_loop is loop:
                return True
            # Different loop; cancel old, create new below.
            self._cancel_periodic_reaper()
        try:
            self._reaper_task = loop.create_task(
                self._periodic_reaper_loop(self._zombie_reaper_interval),
                name="jiuwenbox-zombie-reaper",
            )
        except RuntimeError as exc:
            logger.warning(
                "could not start periodic zombie reaper task: %s",
                exc,
            )
            self._reaper_task = None
            return False
        self._reaper_loop = loop
        return True

    def _cancel_periodic_reaper(self) -> None:
        task = self._reaper_task
        if task is None:
            return
        self._reaper_task = None
        if task.done():
            return
        task.cancel()

    async def _stop_background_processes(self, sandbox_id: str, timeout: float = 5.0) -> None:
        jobs = self._background_processes.pop(sandbox_id, {})
        if not jobs:
            return

        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return

        loop = asyncio.get_running_loop()
        running_jobs = [job for job in jobs.values() if job.exit_code is None]
        for job in running_jobs:
            try:
                await loop.run_in_executor(
                    None,
                    self._bg_kill_via_daemon_blocking,
                    _DaemonBgKillCall(
                        socket_path=socket_path,
                        job_id=job.job_id,
                        signum=signal.SIGTERM,
                    ),
                )
            except (OSError, ValueError):
                # ``OSError`` already covers ``ConnectionError`` and ``socket.timeout`` (G.ERR.09).
                continue

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            still_running = False
            for job in running_jobs:
                await loop.run_in_executor(
                    None,
                    self._sync_background_job_blocking,
                    sandbox_id,
                    job,
                )
                if job.exit_code is None:
                    still_running = True
            if not still_running:
                return
            await asyncio.sleep(0.1)

        for job in running_jobs:
            if job.exit_code is not None:
                continue
            try:
                await loop.run_in_executor(
                    None,
                    self._bg_kill_via_daemon_blocking,
                    _DaemonBgKillCall(
                        socket_path=socket_path,
                        job_id=job.job_id,
                        signum=signal.SIGKILL,
                    ),
                )
            except (OSError, ValueError):
                # ``OSError`` already covers ``ConnectionError`` and ``socket.timeout`` (G.ERR.09).
                continue
            await loop.run_in_executor(
                None,
                self._sync_background_job_blocking,
                sandbox_id,
                job,
            )

    async def exposed_host_socket(self, sandbox_id: str) -> str | None:
        guard = self._socket_guards.get(sandbox_id)
        if guard is None:
            return None
        return await asyncio.to_thread(lambda: guard.exposed(_host_unix_sockets()))

    async def get_sandbox_ip_address(self, sandbox_id: str) -> str | None:
        """Return the IPv4 snapshot injected for the current lifecycle."""
        return self._sandbox_ip_addresses.get(sandbox_id)

    async def create(
        self,
        sandbox_id: str,
        policy_path: Path,
        env: dict[str, str] | None = None,
    ) -> int:
        existing = self._processes.get(sandbox_id)
        if existing is not None:
            if existing.poll() is None:
                raise RuntimeError(f"Sandbox {sandbox_id} already has a running process")
            self._processes.pop(sandbox_id, None)

        policy = _apply_user_namespace(_apply_operator_network_mode(self._load_policy(policy_path)))
        _refuse_root_without_user_namespace(policy)
        self._runtime_policies[sandbox_id] = policy
        self._network_modes[sandbox_id] = policy.network.mode
        self._policy_paths[sandbox_id] = Path(policy_path)

        # A restart may be rebuilding a previously stopped lifecycle. Drop
        # its snapshot before network setup so a failed rebuild cannot expose
        # the old address through the runtime adapter.
        self._sandbox_ip_addresses.pop(sandbox_id, None)
        netns_name = self._ensure_named_netns(sandbox_id, policy)
        if policy.network.mode == NetworkMode.ISOLATED:
            uplink_handle = self._uplink_handles.get(sandbox_id)
            sandbox_ip = uplink_handle.sandbox_ip if uplink_handle is not None else None
        elif policy.network.mode == NetworkMode.HOST:
            sandbox_ip = await asyncio.to_thread(
                network_module.resolve_host_egress_ipv4,
            )
        else:
            # OFFLINE and GUARDED have no uplink address. GUARDED dials
            # public hosts through its proxy, not through a sandbox address.
            sandbox_ip = None
        self._sandbox_ip_addresses[sandbox_id] = sandbox_ip
        self._policy_binds_for_sandbox(sandbox_id, policy)
        self._install_sandbox_host_firewall_rules(sandbox_id, policy)

        # Pre-build expensive per-sandbox artifacts so subsequent ``exec``
        # calls only have to allocate a fresh seccomp memfd and assemble the
        # bwrap argv list.
        self._ensure_launcher_dir(sandbox_id)
        self._prepare_cgroup(sandbox_id, policy)
        if policy.network.mode == NetworkMode.GUARDED:
            # The forwarder connects to this socket. Landlock anchors the rule
            # on the socket itself; the rest of /run stays read-only.
            socket_path = "/run/guarded-proxy.sock"
            if socket_path not in policy.filesystem_policy.read_write:
                policy.filesystem_policy.read_write.append(socket_path)
        self._ensure_landlock_payload(sandbox_id, policy)
        self._daemon_socket_ready[sandbox_id] = False

        try:
            listener = self._create_daemon_listener(sandbox_id, policy)
        except OSError as exc:
            self._teardown_cgroup(sandbox_id)
            self._cleanup_sandbox_artifacts(sandbox_id, netns_name)
            raise RuntimeError(
                f"Failed to bind daemon control listener for sandbox {sandbox_id}: {exc}",
            ) from exc
        listener_fd = listener.fileno()
        self._ensure_disk_watcher()
        if policy.network.mode == NetworkMode.GUARDED:
            try:
                self._start_guarded_proxy(sandbox_id)
            except OSError as exc:
                self._teardown_cgroup(sandbox_id)
                try:
                    listener.close()
                except OSError:
                    pass
                self._cleanup_sandbox_artifacts(sandbox_id, netns_name)
                raise RuntimeError(
                    f"Failed to start guarded proxy for sandbox {sandbox_id}: {exc}"
                ) from exc

        seccomp_fd: int | None = None
        try:
            seccomp_fd = self._open_seccomp_fd_from_bytes(
                self._ensure_seccomp_bpf(sandbox_id, policy),
            )
        except Exception as exc:
            if policy_requests_blocklist(policy.syscall):
                logger.error(
                    "Failed to build seccomp filter for sandbox %s",
                    sandbox_id,
                    exc_info=True,
                )
                self._teardown_cgroup(sandbox_id)
                self._close_guarded_proxy(sandbox_id)
                try:
                    listener.close()
                except OSError:
                    pass
                self._cleanup_sandbox_artifacts(sandbox_id, netns_name)
                raise RuntimeError(
                    f"Failed to build seccomp filter for sandbox {sandbox_id}"
                ) from exc
            logger.warning(
                "Failed to build seccomp filter for sandbox %s; continuing without seccomp",
                sandbox_id,
                exc_info=True,
            )

        try:
            bwrap_args = self._build_sandbox_bwrap_args(
                sandbox_id,
                policy,
                list(SANDBOX_DAEMON_COMMAND),
                workdir=None,
                sandbox_env=env,
                netns_attached=netns_name is not None,
                seccomp_fd=seccomp_fd,
                listener_fd=listener_fd,
                sandbox_ip=sandbox_ip,
            )
        except Exception:
            self._teardown_cgroup(sandbox_id)
            self._close_guarded_proxy(sandbox_id)
            if seccomp_fd is not None:
                _safe_close_fd(seccomp_fd)
            try:
                listener.close()
            except OSError:
                pass
            self._cleanup_sandbox_artifacts(sandbox_id, netns_name)
            raise
        daemon_cmd = self._wrap_command_in_namespace(bwrap_args, netns_name)

        process_env = _sandbox_process_env(env)
        process_env.pop(SANDBOX_IP_ENV, None)
        # ``LISTENER_FD_ENV`` is injected into the sandboxed process via
        # ``BwrapConfig.env`` -> ``bwrap --setenv``; bwrap itself never
        # consumes it, so we no longer set it on the bwrap parent env.

        logger.info("Spawning sandbox daemon for %s", sandbox_id)
        logger.debug("Sandbox daemon bwrap command for %s: %s", sandbox_id, daemon_cmd)

        pass_fd_list: list[int] = [listener_fd]
        if seccomp_fd is not None:
            pass_fd_list.append(seccomp_fd)
        pass_fds = tuple(pass_fd_list)

        # Apply cgroup resource limits *before* spawning bwrap, then migrate
        # the freshly-forked child into the per-sandbox cgroup via
        # ``preexec_fn`` (which runs in the child after ``fork`` but before
        # ``execve``). This is the only race-free way: ``bwrap`` clones
        # immediately on startup to set up its requested namespaces, and any
        # post-spawn ``cgroup.procs`` write from the parent only catches the
        # bwrap host PID -- descendants forked between Popen and the parent
        # attach call remain in the *old* cgroup (cgroup v2 inherits at
        # fork time, not retroactively). Migrating from the child side
        # closes the window entirely.
        #
        # Empty cgroup policies (``policy.cgroup.is_empty()``) are a no-op:
        # ``ProcessRuntime`` does not even probe for a writable cgroup
        # backend, which keeps existing behavior unchanged on hosts without
        # cgroup support.
        cgroup_handle = self._cgroup_handles.get(sandbox_id)
        cgroup_procs_paths = [
            str(group_dir / "cgroup.procs")
            for group_dir in (cgroup_handle.supervisor_paths if cgroup_handle is not None else [])
        ]
        protect_oom = policy.cgroup.memory_max is not None

        def _preexec_attach_to_cgroup() -> None:
            # Runs in the child after fork, before execve. Writing our own
            # PID into the supervisor child's cgroup.procs migrates this
            # process (and so bwrap, and every descendant bwrap spawns)
            # before any user-controlled code starts. The limit parent stays
            # empty. Each command joins a child of this supervisor cgroup,
            # which is the cgroup namespace root. Any OSError
            # here propagates as a nonzero child exit, which the daemon
            # readiness probe surfaces to the caller -- silently leaving
            # the sandbox unconstrained would defeat the policy.
            child_pid = os.getpid()
            for procs_path in cgroup_procs_paths:
                with open(procs_path, "w", encoding="utf-8") as fh:
                    fh.write(str(child_pid))
            # Descendants inherit this score. User commands raise theirs
            # to +1000 before exec so the OOM killer prefers them even
            # when this write is rejected (no CAP_SYS_RESOURCE).
            if protect_oom:
                try:
                    with open("/proc/self/oom_score_adj", "w", encoding="ascii") as fh:
                        fh.write("-1000")
                except OSError:
                    pass

        preexec = _preexec_attach_to_cgroup if cgroup_procs_paths else None

        # Capture daemon stdout/stderr into an anonymous tempfile so that
        # if the supervisor dies before becoming ready we can include the
        # actual error (Python traceback, bwrap/seccomp/landlock message,
        # missing binary, ...) in the ``RuntimeError`` surfaced upstream.
        # The previous implementation routed both streams to ``DEVNULL``,
        # which left operators with only ``exited with code 1`` to go on.
        # The file is unlinked at create time so it cannot leak onto disk
        # under any host path; the parent always closes its handle after
        # startup verification, and the daemon's own fd is reaped by the
        # kernel when the supervisor exits.
        startup_log_file = tempfile.TemporaryFile(
            prefix=f"jiuwenbox-{sandbox_id}-startup-",
            suffix=".log",
        )
        try:
            proc = subprocess.Popen(
                daemon_cmd,
                stdout=startup_log_file,
                stderr=subprocess.STDOUT,
                env=process_env,
                pass_fds=pass_fds,
                start_new_session=True,
                preexec_fn=preexec,
            )
        except Exception:
            startup_log_file.close()
            if seccomp_fd is not None:
                _safe_close_fd(seccomp_fd)
            try:
                listener.close()
            except OSError:
                pass
            if cgroup_handle is not None:
                # The cgroup was created but never populated; tear it down
                # so we don't leak an empty per-sandbox group on the host.
                self._teardown_cgroup(sandbox_id)
            self._close_guarded_proxy(sandbox_id)
            self._cleanup_sandbox_artifacts(sandbox_id, netns_name)
            raise

        if seccomp_fd is not None:
            _safe_close_fd(seccomp_fd)
        # The daemon now owns the listener fd in its process; box-server's
        # copy is no longer useful and must not block accept-loop teardown.
        try:
            listener.close()
        except OSError:
            pass

        self._processes[sandbox_id] = proc
        if cgroup_handle is not None:
            self._cgroup_handles[sandbox_id] = cgroup_handle

        try:
            await self._wait_daemon_ready(
                sandbox_id,
                proc,
                netns_name,
                startup_log_file,
            )
        finally:
            # Parent no longer needs the fd; the daemon keeps writing into
            # its own (kernel-anonymous) copy until it exits.
            try:
                startup_log_file.close()
            except OSError:
                pass
        logger.info("Sandbox daemon started for %s (pid=%d)", sandbox_id, proc.pid)
        return proc.pid

    async def _wait_daemon_ready(
        self,
        sandbox_id: str,
        proc: subprocess.Popen,
        netns_name: str | None,
        startup_log_file: Any | None = None,
    ) -> None:
        """Verify the daemon is alive and mark its IPC channel ready.

        Box-server already created the listener and ``listen()``ed before
        spawning bubblewrap, so the kernel will queue connection attempts
        immediately - there is no socket file we still have to wait for. We
        sleep briefly to ensure the daemon process has had a chance to
        ``accept()`` (so the very first request does not block waiting for
        a worker thread to spin up) and confirm the bwrap parent has not
        already exited with an error.

        ``startup_log_file`` is the tempfile that captured the daemon's
        stdout/stderr; on failure :meth:`_verify_daemon_alive` reads from
        it to enrich the resulting ``RuntimeError`` with the underlying
        diagnostic (Python traceback, bwrap message, ...). It is optional
        so existing call sites and tests that build the runtime by hand
        can still drive the verification step without one.
        """
        await asyncio.sleep(DAEMON_STARTUP_GRACE_SECONDS)
        self._verify_daemon_alive(sandbox_id, proc, netns_name, startup_log_file)
        self._daemon_socket_ready[sandbox_id] = True

    def _verify_daemon_alive(
        self,
        sandbox_id: str,
        proc: subprocess.Popen,
        netns_name: str | None,
        startup_log_file: Any | None = None,
    ) -> None:
        if proc.poll() is None:
            return
        self._processes.pop(sandbox_id, None)
        self._cleanup_sandbox_artifacts(sandbox_id, netns_name)
        log_excerpt = self._read_daemon_startup_log(startup_log_file)
        message = f"Sandbox daemon exited during startup with code {proc.returncode}."
        if log_excerpt:
            # Clients that show one line show the first; the daemon's last
            # line (bwrap's refusal, a traceback's exception) is the reason.
            reason = _last_printable_line(log_excerpt)
            if reason:
                message = f"{message[:-1]}: {reason}"
            message = (
                f"{message}\nCaptured daemon stdout/stderr (truncated to "
                f"{DAEMON_STARTUP_LOG_MAX_BYTES} bytes):\n{log_excerpt}"
            )
        else:
            # The previous code path advertised "stdout/stderr persistence
            # is disabled"; we now always try to capture, so an empty log
            # really does mean the daemon died silently (e.g. via a fast
            # ``exit(1)`` before printing anything).
            message = f"{message} No stdout/stderr was captured before the daemon exited."
        raise RuntimeError(message)

    @staticmethod
    def _read_daemon_startup_log(startup_log_file: Any | None) -> str:
        """Return a bounded UTF-8 excerpt of the daemon's startup log.

        The file is the anonymous tempfile installed by ``_spawn_supervisor``
        as the daemon's stdout/stderr. By the time we get here the daemon
        has already exited (``_verify_daemon_alive`` only calls in after
        ``proc.poll()`` returned a non-None code), so ``read`` will not
        block waiting for additional bytes. All errors are swallowed and
        turned into a synthetic placeholder line: failing to enrich the
        diagnostic must never mask the original ``RuntimeError``.
        """
        if startup_log_file is None:
            return ""
        try:
            startup_log_file.seek(0)
            data = startup_log_file.read(DAEMON_STARTUP_LOG_MAX_BYTES)
        except (OSError, ValueError) as exc:
            return f"<failed to read daemon startup log: {exc}>"
        if not data:
            return ""
        text = data.decode("utf-8", errors="replace").rstrip()
        return text

    def drop_all_host_uplinks(self) -> None:
        """Delete every tracked host veth immediately, without waiting on daemons.

        Used at the start of process shutdown so ``jwbH*`` disappears even if
        later SIGKILL interrupts ``shutdown_all_sandboxes``.
        """
        handles = list(self._uplink_handles.items())
        self._uplink_handles.clear()
        for sandbox_id, handle in handles:
            try:
                network_module.teardown_network_uplink(handle)
            except Exception:
                logger.warning(
                    "Failed to drop host uplink for sandbox %s during shutdown",
                    sandbox_id,
                    exc_info=True,
                )

    def _cleanup_sandbox_artifacts(
        self,
        sandbox_id: str,
        netns_name: str | None,
    ) -> None:
        """Drop every cache that was populated during a failed ``create``."""
        directory_root = self._directory_roots.pop(sandbox_id, None)
        if directory_root is not None:
            shutil.rmtree(directory_root, ignore_errors=True)
        file_root = self._file_roots.pop(sandbox_id, None)
        if file_root is not None:
            shutil.rmtree(file_root, ignore_errors=True)
        launcher_dir = self._launcher_dirs.pop(sandbox_id, None)
        if launcher_dir is not None:
            shutil.rmtree(launcher_dir, ignore_errors=True)
        control_dir = self._control_dirs.pop(sandbox_id, None)
        if control_dir is not None:
            shutil.rmtree(control_dir, ignore_errors=True)
        self._daemon_socket_ready.pop(sandbox_id, None)
        uplink_handle = self._uplink_handles.pop(sandbox_id, None)
        if uplink_handle is not None:
            network_module.teardown_network_uplink(uplink_handle)
        if netns_name and network_module.namespace_exists(netns_name):
            network_module.delete_named_namespace(netns_name)
        self._network_modes.pop(sandbox_id, None)
        self._sandbox_ip_addresses.pop(sandbox_id, None)
        self._runtime_policies.pop(sandbox_id, None)
        self._policy_binds.pop(sandbox_id, None)
        self._seccomp_bpf.pop(sandbox_id, None)
        self._landlock_payloads.pop(sandbox_id, None)
        self._policy_paths.pop(sandbox_id, None)
        self._remove_sandbox_host_firewall_rules(sandbox_id)
        # Drop any cgroup handle that survived a partially-completed create
        # (e.g. setup succeeded but daemon readiness then failed). Calling
        # teardown here keeps the failure path symmetric with stop() so we
        # never leak per-sandbox cgroup dirs in /sys/fs/cgroup.
        self._teardown_cgroup(sandbox_id)

    async def stop(self, sandbox_id: str, timeout: float = 10.0) -> None:
        # A stopped sandbox has no client for the proxy; a later start opens a new one.
        self._close_guarded_proxy(sandbox_id)
        await self._stop_background_processes(sandbox_id)
        proc = self._processes.get(sandbox_id)
        if proc is None:
            self._remove_sandbox_host_firewall_rules(sandbox_id)
            self._teardown_cgroup(sandbox_id)
            return
        if proc.poll() is not None:
            self._processes.pop(sandbox_id, None)
            self._remove_sandbox_host_firewall_rules(sandbox_id)
            self._teardown_cgroup(sandbox_id)
            return

        logger.info("Stopping sandbox %s (pid=%d)", sandbox_id, proc.pid)
        # Politely ask the daemon to drain in-flight IPC requests first;
        # ``SIGTERM`` from the host then trips the kernel's normal default
        # action (the daemon installs no signal handlers, so PID-1 namespace
        # init protection prevents inside-sandbox processes from hijacking
        # this path).
        await self._send_daemon_shutdown(sandbox_id)
        # Briefly give the daemon a chance to exit on its own; if it does we
        # avoid the SIGTERM/SIGKILL escalation entirely.
        loop = asyncio.get_running_loop()
        try:
            await loop.run_in_executor(
                None,
                proc.wait,
                DAEMON_SHUTDOWN_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                self._processes.pop(sandbox_id, None)
                self._daemon_socket_ready.pop(sandbox_id, None)
                self._remove_sandbox_host_firewall_rules(sandbox_id)
                self._teardown_cgroup(sandbox_id)
                return

            try:
                await loop.run_in_executor(None, proc.wait, timeout)
            except subprocess.TimeoutExpired:
                logger.warning("SIGTERM timeout for %s, killing", sandbox_id)
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    self._processes.pop(sandbox_id, None)
                    self._daemon_socket_ready.pop(sandbox_id, None)
                    self._remove_sandbox_host_firewall_rules(sandbox_id)
                    self._teardown_cgroup(sandbox_id)
                    return
                await loop.run_in_executor(None, proc.wait, 5.0)

        self._processes.pop(sandbox_id, None)
        self._daemon_socket_ready.pop(sandbox_id, None)
        self._remove_sandbox_host_firewall_rules(sandbox_id)
        self._teardown_cgroup(sandbox_id)

    def _prepare_cgroup(self, sandbox_id: str, policy: SecurityPolicy) -> None:
        """Create the sandbox cgroup before the daemon starts.

        The command directory is not mounted and is not added to Landlock.
        Each exec opens only that command's ``cgroup.procs`` and passes the
        fd. An empty policy skips this. When this user cannot create a
        cgroup, the sandbox still starts. Memory and process limits are
        absent, and stopping a detached command falls back to the process
        group.
        """
        if policy.cgroup.is_empty():
            return
        try:
            handle = cgroup_module.setup(sandbox_id, policy.cgroup)
        except cgroup_module.CgroupSetupError as exc:
            logger.warning(
                "Sandbox %s has no cgroup limits: %s",
                sandbox_id,
                exc,
            )
            return
        if not handle.supervisor_paths or not handle.command_parent_paths:
            try:
                cgroup_module.teardown(handle)
            except Exception:
                logger.warning(
                    "cgroup teardown failed after missing supervisor child for %s",
                    sandbox_id,
                    exc_info=True,
                )
            raise RuntimeError(
                f"Failed to apply cgroup limits for sandbox {sandbox_id}: "
                "supervisor child was not created"
            )
        self._cgroup_handles[sandbox_id] = handle

    def _open_command_cgroup(
        self, sandbox_id: str
    ) -> tuple[cgroup_module.CommandCgroup | None, ExecResult | None]:
        """Create the command cgroup, or an error result when that fails.

        No handle means this sandbox has no cgroup and exec keeps the
        killpg-only path. A sandbox that has a cgroup must not exec when
        the command child cannot be created.
        """
        handle = self._cgroup_handles.get(sandbox_id)
        if handle is None:
            return None, None
        try:
            command = cgroup_module.create_command_cgroup(handle, uuid.uuid4().hex)
        except cgroup_module.CgroupSetupError as exc:
            logger.error(
                "Failed to create command cgroup for sandbox %s: %s",
                sandbox_id,
                exc,
            )
            return None, ExecResult(
                exit_code=1,
                stdout="",
                stderr=f"failed to create command cgroup: {exc}",
            )
        return command, None

    def _take_command_cgroup_fds(
        self,
        sandbox_id: str,
    ) -> tuple[cgroup_module.CommandCgroup | None, list[int], ExecResult | None]:
        """Create the command cgroup and open its ``cgroup.procs`` fds.

        No handle means this sandbox has no cgroup. A sandbox that has one
        must not exec when the directory cannot be created or the fd cannot
        be opened. There is no mount fallback.
        """
        command, failure = self._open_command_cgroup(sandbox_id)
        if failure is not None or command is None:
            return command, [], failure
        try:
            fds = cgroup_module.open_command_cgroup_fds(command)
        except OSError as exc:
            logger.error(
                "Failed to open command cgroup fd for sandbox %s: %s",
                sandbox_id,
                exc,
            )
            self._release_command_cgroup(command)
            return (
                None,
                [],
                ExecResult(
                    exit_code=1,
                    stdout="",
                    stderr=f"failed to pass command cgroup: {exc}",
                ),
            )
        return command, fds, None

    @staticmethod
    def _release_command_cgroup(command: cgroup_module.CommandCgroup | None) -> None:
        if command is None:
            return
        try:
            cgroup_module.release_command_cgroup(command)
        except Exception:
            logger.warning("command cgroup release failed", exc_info=True)

    def _remember_command_cgroup(
        self,
        sandbox_id: str,
        command_key: str,
        command: cgroup_module.CommandCgroup | None,
    ) -> None:
        if command is None:
            return
        self._command_cgroups[(sandbox_id, command_key)] = command

    def _release_remembered_cgroup(self, sandbox_id: str, command_key: str) -> None:
        command = self._command_cgroups.pop((sandbox_id, command_key), None)
        self._release_command_cgroup(command)

    def _release_sandbox_command_cgroups(self, sandbox_id: str) -> None:
        keys = [key for key in self._command_cgroups if key[0] == sandbox_id]
        for key in keys:
            self._release_command_cgroup(self._command_cgroups.pop(key, None))

    def _teardown_cgroup(self, sandbox_id: str) -> None:
        """Drop the per-sandbox cgroup (if any) created during ``create``.

        No-op when ``create`` never set up a cgroup (e.g. the policy left
        ``cgroup`` empty, or setup failed and was already rolled back).
        Cgroup teardown is best-effort and must not block sandbox
        deletion - any retained directory only wastes a few inodes in
        ``/sys/fs/cgroup`` and gets noticed via the warning log.
        """
        self._release_sandbox_command_cgroups(sandbox_id)
        handle = self._cgroup_handles.pop(sandbox_id, None)
        if handle is None:
            return
        try:
            cgroup_module.teardown(handle)
        except Exception:
            logger.warning(
                "cgroup teardown raised for sandbox %s; ignoring",
                sandbox_id,
                exc_info=True,
            )

    async def is_running(self, sandbox_id: str) -> bool:
        proc = self._processes.get(sandbox_id)
        if proc is None:
            return False
        return proc.poll() is None

    async def update_network_policy(
        self,
        sandbox_id: str,
        network_policy: NetworkPolicy,
    ) -> None:
        """Hot-replace egress/ingress iptables rules for a running sandbox.

        Requires an existing named network namespace (``network.mode: isolated``).
        Updates the in-memory runtime policy cache so subsequent restarts that
        reload from disk stay consistent with the manager's written YAML.
        """
        if network_policy.mode != NetworkMode.ISOLATED:
            raise RuntimeError(
                f"Cannot hot-update network rules for sandbox '{sandbox_id}': "
                f"network.mode is '{network_policy.mode.value}' (requires isolated)"
            )

        namespace = self._netns_names.get(
            sandbox_id,
            network_module.netns_name_for_sandbox(sandbox_id),
        )
        if not network_module.namespace_exists(namespace):
            raise RuntimeError(
                f"Cannot hot-update network rules for sandbox '{sandbox_id}': "
                f"network namespace '{namespace}' does not exist"
            )

        cached = self._runtime_policies.get(sandbox_id)
        if cached is not None:
            self._runtime_policies[sandbox_id] = cached.model_copy(
                update={"network": network_policy},
            )

        loop = asyncio.get_running_loop()
        await loop.run_in_executor(
            None,
            network_module.replace_network_isolation,
            network_policy,
            namespace,
        )

    def get_exit_diagnostics(self, sandbox_id: str) -> str:
        """Return diagnostics for a sandbox whose lifecycle process is not running.

        Per-sandbox runtime stdout/stderr is no longer captured to disk
        (the legacy ``runtime.log`` was removed; audit.log carries the
        per-command stdout/stderr instead). Callers should treat this
        as a short "process gone" signal and rely on ``audit.log`` plus
        the standard Python logger for context.
        """
        proc = self._processes.get(sandbox_id)
        returncode = None if proc is None else proc.poll()
        return f"Sandbox lifecycle process is not running; returncode={returncode}"

    def _daemon_ipc_available(self, sandbox_id: str) -> bool:
        if not self._daemon_socket_ready.get(sandbox_id, False):
            return False
        proc = self._processes.get(sandbox_id)
        if proc is None or proc.poll() is not None:
            return False
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None:
            return False
        try:
            return socket_path.exists()
        except OSError:
            return False

    @staticmethod
    def _connect_daemon_socket(socket_path: Path) -> socket.socket:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(DAEMON_CONNECT_TIMEOUT_SECONDS)
        try:
            sock.connect(str(socket_path))
        except OSError:
            sock.close()
            raise
        return sock

    @staticmethod
    def _send_request_blob(
        sock: socket.socket,
        header_blob: bytes,
        stdin_bytes: bytes | None,
        cgroup_fds: list[int] | None = None,
    ) -> None:
        fds = list(cgroup_fds or ())
        if fds:
            send_frame_with_fds(sock, header_blob, fds)
        else:
            send_frame(sock, header_blob)
        if stdin_bytes:
            sock.sendall(stdin_bytes)

    @staticmethod
    def _exec_result_from_daemon_response(response: dict[str, Any]) -> ExecResult:
        """Map a daemon exec response onto :class:`ExecResult`.

        ``timed_out`` is set only when the daemon's ``error`` field is
        ``timeout``. An exit code of 124 from any other failure stays false.
        """
        error = response.get("error")
        return ExecResult(
            exit_code=int(response.get("exit_code", 1)),
            stdout=str(response.get("stdout", "")),
            stderr=str(response.get("stderr", "")),
            timed_out=error == "timeout",
        )

    @staticmethod
    def _read_response_blob(sock: socket.socket) -> dict[str, Any]:
        blob = recv_frame(sock, DAEMON_MAX_RESPONSE_BYTES)
        return json.loads(blob.decode("utf-8"))

    def _fastpath_admit(self, sandbox_id: str) -> bool:
        """Whether ``sandbox_id`` may use the Python fast path (global cap).

        The first fast-path *candidate* request from a sandbox activates that
        sandbox's worker pool inside its daemon. Callers must have already
        confirmed the command is a fast-path candidate before admitting, so
        the quota is only consumed by commands that will actually take the fast
        path (not by e.g. ``ls``). Once ``_fastpath_max_sandboxes`` sandboxes
        have activated in this process, further sandboxes are not marked and
        their ``python3 -c`` requests take the normal ``/exec`` path.
        ``cleanup`` (sandbox delete) releases the slot. This yields a hard
        worst-case worker bound of ``cap × per-sandbox cap`` and bounds the
        startup-storm blast radius when many sandboxes cold-start together.
        """
        if sandbox_id in self._fastpath_activated:
            return True
        with self._fastpath_admit_lock:
            if len(self._fastpath_activated) >= self._fastpath_max_sandboxes:
                return False
            self._fastpath_activated.add(sandbox_id)
            return True

    def _fastpath_cgroup_allows(self, sandbox_id: str) -> bool:
        """False when this sandbox's cgroup cannot spare a resident worker pool.

        The pool lives in the same cgroup and pid namespace as the user
        command. A tight ``pids.max`` is already full once the workers
        exist, so the command fails with EAGAIN before it runs. A tight
        ``memory.max`` lets the OOM killer take the daemon instead of the
        allocating child. Either case falls through to a single
        ``subprocess`` spawn, which only needs one extra process.
        """
        policy = self._runtime_policies.get(sandbox_id)
        if policy is None:
            return True
        return _cgroup_allows_fastpath(policy.cgroup)

    def _use_python_fastpath(self, command: list[str], sandbox_id: str) -> bool:
        """Whether this exec should be marked for the in-sandbox fast path.

        The candidate check runs before admission so a non-candidate such as
        ``ls`` does not consume a global fast-path slot. A tight cgroup also
        stays on the normal spawn path.
        """
        if not _python_fastpath_enabled():
            return False
        if not _python_fastpath_candidate(command):
            return False
        if not self._fastpath_cgroup_allows(sandbox_id):
            return False
        return self._fastpath_admit(sandbox_id)

    def _run_daemon_exec(self, call: _DaemonExecCall) -> ExecResult | None:
        """Run one IPC exec on a worker thread.

        Returns ``None`` when this call was cancelled. Closing the socket
        wakes the blocked read with ``OSError`` (``EBADF``) or
        ``ConnectionError``. That exception is handled on this thread so
        the executor future completes with a result. Nothing is left
        "never retrieved", and the transport handlers must not treat the
        close as a dead daemon.
        """
        try:
            return self._exec_via_daemon_blocking(call)
        except Exception:
            if call.ipc.was_cancelled():
                return None
            raise

    def _exec_via_daemon_blocking(self, call: _DaemonExecCall) -> ExecResult | None:
        """Run one ``exec`` over the IPC channel and return an ``ExecResult``.

        Executed via a worker thread so the asyncio event loop does not block
        on the synchronous Unix-socket IO. The daemon ``communicate()``s the
        child entirely before responding, so we only have to handle the
        request/response pair here. Returns ``None`` when cancel closed this
        call's socket before the command could start, or while the read was
        in flight. The daemon is still healthy in that case.
        """
        if not call.fd_owner.claim():
            # The cancel came first and closed the cgroup fds.
            return None
        request_payload: dict[str, Any] = {
            "command": list(call.command),
            "stdin_size": len(call.stdin_bytes or b""),
        }
        # A command cgroup is joined from the passed fd. The resident
        # fast path has no preexec hook, so it cannot take that fd.
        if call.cgroup_fds:
            request_payload["cgroup_fd_count"] = len(call.cgroup_fds)
        elif self._use_python_fastpath(list(call.command), call.sandbox_id) and not (
            call.env_remove or call.env_remove_prefixes
        ):
            request_payload["python_fastpath"] = True
        if call.env:
            request_payload["env"] = dict(call.env)
        if call.env_remove:
            request_payload["env_remove"] = list(call.env_remove)
        if call.env_remove_prefixes:
            request_payload["env_remove_prefixes"] = list(call.env_remove_prefixes)
        if call.workdir:
            request_payload["workdir"] = call.workdir
        if call.timeout is not None:
            request_payload["timeout"] = call.timeout
        header_blob = encode_request(
            request_type=REQUEST_TYPE_EXEC,
            payload=request_payload,
        )
        if len(header_blob) > MAX_HEADER_BYTES:
            _close_cgroup_fds(call.cgroup_fds)
            return ExecResult(
                exit_code=1,
                stderr=(
                    f"daemon request header too large ({len(header_blob)} > {MAX_HEADER_BYTES})"
                ),
            )

        try:
            sock = self._connect_daemon_socket(call.socket_path)
        except OSError:
            _close_cgroup_fds(call.cgroup_fds)
            raise
        try:
            # Cancel may have won before this thread connected. Close the
            # new socket immediately so the command is never sent.
            if not call.ipc.attach_or_close(sock):
                return None
            # The daemon waits for the user command to finish, kills it,
            # then drains pipes before responding. The margin is strictly
            # longer than that post-kill drain, so this read is still open
            # when the daemon sends "Command timed out". When no exec
            # timeout is configured, use a bounded default instead of
            # waiting forever on the socket.
            if call.timeout is not None:
                sock.settimeout(call.timeout + EXEC_IPC_READ_MARGIN_SECONDS)
            else:
                sock.settimeout(DEFAULT_EXEC_IPC_READ_TIMEOUT_SECONDS)
            self._send_request_blob(sock, header_blob, call.stdin_bytes, list(call.cgroup_fds))
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            response = self._read_response_blob(sock)
        except OSError:
            # A cancel closes this socket from the event-loop task while
            # this thread is blocked in recv. That is not a daemon failure.
            if call.ipc.was_cancelled():
                return None
            raise
        finally:
            _close_cgroup_fds(call.cgroup_fds)
            with contextlib.suppress(OSError):
                sock.close()
            call.ipc.release()

        return self._exec_result_from_daemon_response(response)

    def _exec_background_via_daemon_blocking(
        self,
        call: _DaemonBgExecCall,
    ) -> dict[str, Any]:
        if not call.fd_owner.claim():
            return {"ok": False, "started": False, "stderr": "background exec was cancelled"}
        request_payload: dict[str, Any] = {
            "job_id": call.job_id,
            "command": list(call.command),
            "stdin_size": len(call.stdin_bytes or b""),
        }
        if call.env:
            request_payload["env"] = dict(call.env)
        if call.workdir:
            request_payload["workdir"] = call.workdir
        if call.cgroup_fds:
            request_payload["cgroup_fd_count"] = len(call.cgroup_fds)
        header_blob = encode_request(
            request_type=REQUEST_TYPE_EXEC_BACKGROUND,
            payload=request_payload,
        )
        if len(header_blob) > MAX_HEADER_BYTES:
            _close_cgroup_fds(call.cgroup_fds)
            return {
                "ok": False,
                "started": False,
                "stderr": (
                    f"daemon request header too large ({len(header_blob)} > {MAX_HEADER_BYTES})"
                ),
            }

        try:
            sock = self._connect_daemon_socket(call.socket_path)
        except OSError:
            _close_cgroup_fds(call.cgroup_fds)
            raise
        try:
            sock.settimeout(30.0)
            self._send_request_blob(sock, header_blob, call.stdin_bytes, list(call.cgroup_fds))
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            return self._read_response_blob(sock)
        finally:
            _close_cgroup_fds(call.cgroup_fds)
            try:
                sock.close()
            except OSError:
                pass

    def _bg_status_via_daemon_blocking(
        self,
        call: _DaemonBgStatusCall,
    ) -> dict[str, Any]:
        header_blob = encode_request(
            request_type=REQUEST_TYPE_BG_STATUS,
            payload={"job_id": call.job_id},
        )
        sock = self._connect_daemon_socket(call.socket_path)
        try:
            sock.settimeout(30.0)
            self._send_request_blob(sock, header_blob, None)
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            return self._read_response_blob(sock)
        finally:
            try:
                sock.close()
            except OSError:
                pass

    def _bg_kill_via_daemon_blocking(
        self,
        call: _DaemonBgKillCall,
    ) -> dict[str, Any]:
        header_blob = encode_request(
            request_type=REQUEST_TYPE_BG_KILL,
            payload={"job_id": call.job_id, "signum": call.signum},
        )
        sock = self._connect_daemon_socket(call.socket_path)
        try:
            sock.settimeout(30.0)
            self._send_request_blob(sock, header_blob, None)
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            return self._read_response_blob(sock)
        finally:
            try:
                sock.close()
            except OSError:
                pass

    def _cgroup_oom_kill_count(self, sandbox_id: str) -> int:
        handle = self._cgroup_handles.get(sandbox_id)
        if handle is None:
            return 0
        return cgroup_module.oom_kill_count(handle)

    async def _exec_via_daemon(
        self,
        sandbox_id: str,
        request: RuntimeExecRequest,
    ) -> ExecResult:
        """Run an ``exec`` over the daemon IPC channel.

        Transport-level failures (connection refused, daemon crashed,
        timeout, framing/JSON corruption) surface as a synthetic
        ``ExecResult`` with a non-zero exit code so callers see the same
        value-shape regardless of whether the IPC roundtrip succeeded.
        Whenever transport fails the daemon is also flagged unhealthy so
        the next call short-circuits without attempting another connect.
        Cancelling this call closes only its socket and does not flag the
        daemon unhealthy.
        """
        low_disk = self._disk_floor_result(sandbox_id)
        if low_disk is not None:
            return low_disk
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return ExecResult(
                exit_code=1,
                stdout="",
                stderr=(
                    f"sandbox {sandbox_id!r} daemon IPC channel unavailable; "
                    "the daemon is not running or its control socket is gone"
                ),
                failed_before_dispatch=True,
            )

        loop = asyncio.get_running_loop()
        oom_before = self._cgroup_oom_kill_count(sandbox_id)
        command_cgroup, cgroup_fds, failure = self._take_command_cgroup_fds(sandbox_id)
        if failure is not None:
            return failure
        slot = _ExecIpcSlot()
        call = _DaemonExecCall(
            socket_path=socket_path,
            sandbox_id=sandbox_id,
            command=list(request.command),
            env=dict(request.env) if request.env else None,
            env_remove=tuple(request.env_remove or ()),
            env_remove_prefixes=tuple(request.env_remove_prefixes or ()),
            workdir=request.workdir,
            stdin_bytes=request.stdin_data,
            timeout=request.timeout,
            ipc=slot,
            cgroup_fds=tuple(cgroup_fds),
        )
        worker = loop.run_in_executor(None, self._run_daemon_exec, call)
        try:
            try:
                result = await worker
            except asyncio.CancelledError:
                # Fully close this call's socket. The daemon killpg's only the
                # command on this connection. The command cgroup kill stops
                # setsid children the process group no longer contains. Do not
                # clear ``_daemon_socket_ready``: the daemon is still healthy,
                # and the worker's EBADF must not reach the transport handlers.
                slot.cancel_and_close()
                if call.fd_owner.claim():
                    _close_cgroup_fds(call.cgroup_fds)
                self._release_command_cgroup(command_cgroup)
                command_cgroup = None
                _consume_abandoned_worker(worker)
                raise
            if result is None:
                # Cancel won before this await observed it. Same rule: the
                # daemon stays available, and this is not a transport failure.
                raise asyncio.CancelledError
            return result
        except (ConnectionError, ValueError) as exc:
            # ``ValueError`` already covers ``json.JSONDecodeError`` (G.ERR.09).
            self._daemon_socket_ready[sandbox_id] = False
            if self._cgroup_oom_kill_count(sandbox_id) > oom_before:
                # The memory cap killed a process in this cgroup and the
                # daemon died with it, so no response frame was written.
                # Report the kill instead of a transport error.
                logger.warning(
                    "Sandbox %s cgroup OOM-killed a process during exec; daemon IPC dropped: %s",
                    sandbox_id,
                    exc,
                )
                return ExecResult(
                    exit_code=137,
                    stdout="",
                    stderr="Killed\n",
                )
            logger.warning(
                "Daemon IPC transport failure for sandbox %s: %s",
                sandbox_id,
                exc,
            )
            return ExecResult(
                exit_code=1,
                stdout="",
                stderr=f"daemon IPC transport failure: {exc}",
            )
        except TimeoutError as exc:
            self._daemon_socket_ready[sandbox_id] = False
            logger.warning(
                "Daemon IPC timeout for sandbox %s: %s",
                sandbox_id,
                exc,
            )
            return ExecResult(
                exit_code=124,
                stdout="",
                stderr=f"daemon IPC timeout: {exc}",
            )
        except OSError as exc:
            if exc.errno in FATAL_DAEMON_ERRNOS:
                # Daemon is genuinely gone - flip the flag so future
                # callers stop trying this socket and fall back.
                self._daemon_socket_ready[sandbox_id] = False
                logger.warning(
                    "Daemon IPC unavailable for sandbox %s (fatal errno=%s): %s",
                    sandbox_id,
                    exc.errno,
                    exc,
                )
                return ExecResult(
                    exit_code=1,
                    stdout="",
                    stderr=f"daemon IPC unavailable: {exc}",
                )
            if exc.errno in RECOVERABLE_DAEMON_ERRNOS:
                # This is just transient host-side pressure (EMFILE,
                # EAGAIN, ENOMEM, ...). Don't poison the daemon - the
                # next request should be able to use the fast path.
                logger.warning(
                    "Daemon IPC transient failure for sandbox %s (errno=%s): %s",
                    sandbox_id,
                    exc.errno,
                    exc,
                )
                return ExecResult(
                    exit_code=1,
                    stdout="",
                    stderr=f"daemon IPC transient failure: {exc}",
                )
            raise
        finally:
            # Timeout, success, and transport failure all end the command.
            # Releasing here kills setsid children and removes only this
            # command's cgroup.
            self._release_command_cgroup(command_cgroup)

    def _file_op_unavailable(self, sandbox_id: str) -> RuntimeFileOpResult:
        return RuntimeFileOpResult(
            ok=False,
            error="daemon_unavailable",
            detail=(
                f"sandbox {sandbox_id!r} daemon IPC channel unavailable; "
                "the daemon is not running or its control socket is gone"
            ),
        )

    def _file_op_transport_failure(
        self,
        sandbox_id: str,
        exc: BaseException,
        *,
        fatal: bool = True,
    ) -> RuntimeFileOpResult:
        """Build a transport-failure result.

        If ``fatal`` is true the sandbox's daemon is flagged unhealthy so
        subsequent callers fall back to the legacy ``bash`` / ``python3``
        path. Recoverable resource-pressure errors (EMFILE, EAGAIN, ...)
        should pass ``fatal=False`` so the next request can still take
        the IPC fast path - otherwise a single transient blip permanently
        demotes the sandbox to the slow exec fallback and turns subsequent
        calls into ~hundreds of ms each.
        """
        if fatal:
            self._daemon_socket_ready[sandbox_id] = False
        logger.warning(
            "Daemon IPC %s failure during file-op for sandbox %s: %s",
            "transport" if fatal else "transient",
            sandbox_id,
            exc,
        )
        return RuntimeFileOpResult(
            ok=False,
            error="transport_failure",
            detail=str(exc),
        )

    def _write_file_via_daemon_blocking(
        self,
        socket_path: Path,
        sandbox_path: str,
        content: bytes,
        mkdir_parents: bool,
        mode: int | None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "path": sandbox_path,
            "content_size": len(content),
            "mkdir_parents": mkdir_parents,
        }
        if mode is not None:
            payload["mode"] = mode
        header_blob = encode_request(
            request_type=REQUEST_TYPE_WRITE_FILE,
            payload=payload,
        )
        sock = self._connect_daemon_socket(socket_path)
        try:
            sock.settimeout(DAEMON_FILE_OP_TIMEOUT_SECONDS)
            self._send_request_blob(sock, header_blob, content)
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            return self._read_response_blob(sock)
        finally:
            try:
                sock.close()
            except OSError:
                pass

    def _read_file_via_daemon_blocking(
        self,
        socket_path: Path,
        sandbox_path: str,
    ) -> tuple[dict[str, Any], bytes]:
        header_blob = encode_request(
            request_type=REQUEST_TYPE_READ_FILE,
            payload={"path": sandbox_path},
        )
        sock = self._connect_daemon_socket(socket_path)
        try:
            sock.settimeout(DAEMON_FILE_OP_TIMEOUT_SECONDS)
            self._send_request_blob(sock, header_blob, None)
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            response = self._read_response_blob(sock)
            content = b""
            if response.get("ok"):
                size = int(response.get("content_size") or 0)
                if size > 0:
                    content = recv_frame(sock, MAX_FILE_BYTES)
                    if len(content) != size:
                        raise ConnectionError(
                            f"daemon returned {len(content)} bytes but advertised {size}",
                        )
            return response, content
        finally:
            try:
                sock.close()
            except OSError:
                pass

    def _list_dir_via_daemon_blocking(
        self,
        call: _DaemonListDirCall,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "path": call.sandbox_path,
            "recursive": call.recursive,
            "include_files": call.include_files,
            "include_dirs": call.include_dirs,
        }
        if call.max_depth is not None:
            payload["max_depth"] = call.max_depth
        header_blob = encode_request(
            request_type=REQUEST_TYPE_LIST_DIR,
            payload=payload,
        )
        sock = self._connect_daemon_socket(call.socket_path)
        try:
            sock.settimeout(DAEMON_FILE_OP_TIMEOUT_SECONDS)
            self._send_request_blob(sock, header_blob, None)
            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            return self._read_response_blob(sock)
        finally:
            try:
                sock.close()
            except OSError:
                pass

    @staticmethod
    def _file_op_result_from_response(response: dict[str, Any]) -> RuntimeFileOpResult:
        if response.get("ok"):
            return RuntimeFileOpResult(ok=True)
        return RuntimeFileOpResult(
            ok=False,
            error=str(response.get("error") or "io_error"),
            errno=int(response["errno"]) if isinstance(response.get("errno"), int) else None,
            detail=str(response.get("stderr") or response.get("detail") or ""),
        )

    async def write_file(
        self,
        sandbox_id: str,
        sandbox_path: str,
        content: bytes,
        *,
        mkdir_parents: bool = True,
        mode: int | None = None,
    ) -> RuntimeFileOpResult:
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return self._file_op_unavailable(sandbox_id)
        if len(content) > MAX_FILE_BYTES:
            return RuntimeFileOpResult(
                ok=False,
                error="too_large",
                detail=(f"content size {len(content)} exceeds limit {MAX_FILE_BYTES}"),
            )

        loop = asyncio.get_running_loop()
        try:
            response = await loop.run_in_executor(
                None,
                self._write_file_via_daemon_blocking,
                socket_path,
                sandbox_path,
                content,
                mkdir_parents,
                mode,
            )
        except (ConnectionError, ValueError) as exc:
            # ``ValueError`` already covers ``json.JSONDecodeError`` (G.ERR.09).
            return self._file_op_transport_failure(sandbox_id, exc)
        except TimeoutError as exc:
            return self._file_op_transport_failure(sandbox_id, exc)
        except OSError as exc:
            if exc.errno in FATAL_DAEMON_ERRNOS:
                return self._file_op_transport_failure(sandbox_id, exc)
            if exc.errno in RECOVERABLE_DAEMON_ERRNOS:
                return self._file_op_transport_failure(sandbox_id, exc, fatal=False)
            raise
        return self._file_op_result_from_response(response)

    async def read_file(
        self,
        sandbox_id: str,
        sandbox_path: str,
    ) -> RuntimeFileOpResult:
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return self._file_op_unavailable(sandbox_id)

        loop = asyncio.get_running_loop()
        try:
            response, content = await loop.run_in_executor(
                None,
                self._read_file_via_daemon_blocking,
                socket_path,
                sandbox_path,
            )
        except (ConnectionError, ValueError) as exc:
            # ``ValueError`` already covers ``json.JSONDecodeError`` (G.ERR.09).
            return self._file_op_transport_failure(sandbox_id, exc)
        except TimeoutError as exc:
            return self._file_op_transport_failure(sandbox_id, exc)
        except OSError as exc:
            if exc.errno in FATAL_DAEMON_ERRNOS:
                return self._file_op_transport_failure(sandbox_id, exc)
            if exc.errno in RECOVERABLE_DAEMON_ERRNOS:
                return self._file_op_transport_failure(sandbox_id, exc, fatal=False)
            raise

        if response.get("ok"):
            return RuntimeFileOpResult(ok=True, content=content)
        return self._file_op_result_from_response(response)

    async def list_dir(
        self,
        sandbox_id: str,
        sandbox_path: str,
        *,
        recursive: bool = False,
        max_depth: int | None = None,
        include_files: bool = True,
        include_dirs: bool = True,
    ) -> RuntimeFileOpResult:
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return self._file_op_unavailable(sandbox_id)

        loop = asyncio.get_running_loop()
        try:
            response = await loop.run_in_executor(
                None,
                self._list_dir_via_daemon_blocking,
                _DaemonListDirCall(
                    socket_path=socket_path,
                    sandbox_path=sandbox_path,
                    recursive=recursive,
                    max_depth=max_depth,
                    include_files=include_files,
                    include_dirs=include_dirs,
                ),
            )
        except (ConnectionError, ValueError) as exc:
            # ``ValueError`` already covers ``json.JSONDecodeError`` (G.ERR.09).
            return self._file_op_transport_failure(sandbox_id, exc)
        except TimeoutError as exc:
            return self._file_op_transport_failure(sandbox_id, exc)
        except OSError as exc:
            if exc.errno in FATAL_DAEMON_ERRNOS:
                return self._file_op_transport_failure(sandbox_id, exc)
            if exc.errno in RECOVERABLE_DAEMON_ERRNOS:
                return self._file_op_transport_failure(sandbox_id, exc, fatal=False)
            raise

        if response.get("ok"):
            items = response.get("items")
            if not isinstance(items, list):
                items = []
            return RuntimeFileOpResult(ok=True, items=items)
        return self._file_op_result_from_response(response)

    async def _send_daemon_shutdown(self, sandbox_id: str) -> None:
        """Politely ask the daemon to drain and exit before sending SIGTERM."""
        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_socket_ready.get(sandbox_id, False):
            return
        if not socket_path.exists():
            return

        def _ask_shutdown(path: Path) -> None:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(DAEMON_SHUTDOWN_TIMEOUT_SECONDS)
            try:
                sock.connect(str(path))
                send_frame(
                    sock,
                    encode_request(request_type=REQUEST_TYPE_SHUTDOWN),
                )
                try:
                    recv_frame(sock, MAX_HEADER_BYTES)
                except OSError:
                    # ``OSError`` already covers ``ConnectionError`` (G.ERR.09).
                    pass
            finally:
                try:
                    sock.close()
                except OSError:
                    pass

        loop = asyncio.get_running_loop()
        try:
            await asyncio.wait_for(
                loop.run_in_executor(None, _ask_shutdown, socket_path),
                timeout=DAEMON_SHUTDOWN_TIMEOUT_SECONDS,
            )
        except (TimeoutError, OSError) as exc:
            logger.debug(
                "Failed to send daemon shutdown for %s: %s",
                sandbox_id,
                exc,
            )

    def _ensure_exec_semaphore(self) -> asyncio.Semaphore:
        """Lazily build the per-runtime ``exec`` admission semaphore.

        Cannot be created in ``__init__`` because ``ProcessRuntime`` may
        be instantiated before any event loop is running (e.g. CLI tools
        or pytest fixtures), and ``asyncio.Semaphore`` will then bind to
        the wrong loop. By creating it the first time ``exec`` actually
        awaits inside the server's loop, we guarantee it is bound to the
        loop that will end up signalling it.
        """
        sem = self._exec_semaphore
        if sem is None:
            sem = asyncio.Semaphore(self._exec_concurrency_limit)
            self._exec_semaphore = sem
        return sem

    async def exec(
        self,
        sandbox_id: str,
        request: RuntimeExecRequest,
    ) -> ExecResult:
        """Execute a command in the sandbox via the daemon IPC channel.

        Each sandbox owns a long-running in-sandbox daemon (PID 1 of its
        own PID namespace) that bubblewrap set up once at sandbox creation
        with the full namespace/mount/seccomp/Landlock envelope. ``exec``
        therefore boils down to a single Unix-socket roundtrip; bubblewrap
        is **not** spawned per call. The same security envelope is
        inherited by every command the daemon ``fork+exec``s.

        Concurrency is gated by ``_exec_semaphore`` to keep the number of
        in-flight CPU-heavy commands below ``JIUWENBOX_EXEC_CONCURRENCY``
        (defaulted to the box's usable CPU count). Without this cap,
        running more concurrent ``exec`` calls than there are CPUs causes
        super-linear latency growth - the typical "throughput collapse"
        pattern of oversubscribed CPU-bound workloads. File-ops fast
        paths (``write_file``/``read_file``/``list_dir``) are *not*
        throttled because they are I/O-bound and barely consume CPU.
        """
        logger.info(
            "Executing command in sandbox %s via daemon IPC: %s",
            sandbox_id,
            _summarize_command(list(request.command)),
        )
        semaphore = self._ensure_exec_semaphore()
        async with semaphore:
            return await self._exec_via_daemon(sandbox_id, request)

    async def exec_background(
        self,
        sandbox_id: str,
        request: RuntimeBackgroundExecRequest,
    ) -> BackgroundExecResult:
        if self._writable_binds_are_low(sandbox_id):
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=(
                    "sandbox stopped the command because less than 1 GiB is free "
                    "on the workspace filesystem"
                ),
            )
        self._reap_background_processes(sandbox_id)

        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=(
                    f"sandbox {sandbox_id!r} daemon IPC channel unavailable; "
                    "the daemon is not running or its control socket is gone"
                ),
            )

        command_cgroup, cgroup_fds, failure = self._take_command_cgroup_fds(sandbox_id)
        if failure is not None:
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=failure.stderr,
            )
        loop = asyncio.get_running_loop()
        call = _DaemonBgExecCall(
            socket_path=socket_path,
            job_id=request.job_id,
            command=list(request.command),
            env=dict(request.env) if request.env else None,
            workdir=request.workdir,
            stdin_bytes=request.stdin_data,
            cgroup_fds=tuple(cgroup_fds),
        )
        try:
            response = await loop.run_in_executor(
                None, self._exec_background_via_daemon_blocking, call
            )
        except asyncio.CancelledError:
            # Nobody gets this job's id, so its cgroup is released: a job the
            # worker still starts is killed and cannot join it.
            if call.fd_owner.claim():
                _close_cgroup_fds(call.cgroup_fds)
            self._release_command_cgroup(command_cgroup)
            raise
        except (ConnectionError, ValueError) as exc:
            self._release_command_cgroup(command_cgroup)
            self._daemon_socket_ready[sandbox_id] = False
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=f"daemon IPC transport failure: {exc}",
            )
        except TimeoutError as exc:
            self._release_command_cgroup(command_cgroup)
            self._daemon_socket_ready[sandbox_id] = False
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=f"daemon IPC timeout: {exc}",
            )
        except OSError as exc:
            self._release_command_cgroup(command_cgroup)
            if exc.errno in FATAL_DAEMON_ERRNOS:
                self._daemon_socket_ready[sandbox_id] = False
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=f"daemon IPC unavailable: {exc}",
            )

        if not response.get("ok") or not response.get("started", False):
            self._release_command_cgroup(command_cgroup)
            error = response.get("stderr") or response.get("error") or "unknown error"
            return BackgroundExecResult(
                started=False,
                command=list(request.command),
                error_message=str(error),
            )

        pid = response.get("pid")
        pid_int = pid if isinstance(pid, int) else None
        running = response.get("running")
        running_bool = running if isinstance(running, bool) else True
        exit_code = response.get("exit_code")
        exit_code_int = exit_code if isinstance(exit_code, int) else None

        job = BackgroundJob(
            job_id=request.job_id,
            sandbox_id=sandbox_id,
            command=list(request.command),
            pid=pid_int,
            workdir=request.workdir,
            exit_code=exit_code_int if not running_bool else None,
        )
        if not running_bool and job.finished_at is None:
            job.finished_at = datetime.now(UTC)

        jobs = self._background_jobs_for_sandbox(sandbox_id)
        jobs[request.job_id] = job
        if running_bool:
            self._remember_command_cgroup(sandbox_id, request.job_id, command_cgroup)
        else:
            self._release_command_cgroup(command_cgroup)

        logger.info(
            "Started background command in sandbox %s (job=%s pid=%s): %s",
            sandbox_id,
            request.job_id,
            pid_int,
            _summarize_command(list(request.command)),
        )
        return BackgroundExecResult(
            started=True,
            job_id=request.job_id,
            pid=pid_int,
            command=list(request.command),
            running=running_bool,
            exit_code=exit_code_int,
        )

    async def get_background_job(
        self,
        sandbox_id: str,
        job_id: str,
    ) -> BackgroundJobStatus:
        job = self._get_background_job_record(sandbox_id, job_id)
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(
            None,
            self._sync_background_job_blocking,
            sandbox_id,
            job,
        )
        return self._job_status(job)

    async def list_background_jobs(
        self,
        sandbox_id: str,
        *,
        running_only: bool = False,
    ) -> list[BackgroundJobSummary]:
        jobs = list(self._background_jobs_for_sandbox(sandbox_id).values())
        loop = asyncio.get_running_loop()
        for job in jobs:
            await loop.run_in_executor(
                None,
                self._sync_background_job_blocking,
                sandbox_id,
                job,
            )
        summaries = [self._job_summary(job) for job in jobs]
        if running_only:
            summaries = [item for item in summaries if item.running]
        summaries.sort(key=lambda item: item.started_at, reverse=True)
        return summaries

    async def kill_background_job(
        self,
        sandbox_id: str,
        job_id: str,
        signum: int = 15,
    ) -> KillBackgroundJobResult:
        job = self._get_background_job_record(sandbox_id, job_id)
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(
            None,
            self._sync_background_job_blocking,
            sandbox_id,
            job,
        )
        if job.exit_code is not None:
            self._release_remembered_cgroup(sandbox_id, job_id)
            return KillBackgroundJobResult(
                job_id=job_id,
                killed=False,
                reason="already_exited",
                exit_code=job.exit_code,
            )

        socket_path = self._control_socket_host_path(sandbox_id)
        if socket_path is None or not self._daemon_ipc_available(sandbox_id):
            self._release_remembered_cgroup(sandbox_id, job_id)
            return KillBackgroundJobResult(
                job_id=job_id,
                killed=False,
                reason="permission_denied",
                exit_code=job.exit_code,
            )

        try:
            response = await loop.run_in_executor(
                None,
                self._bg_kill_via_daemon_blocking,
                _DaemonBgKillCall(
                    socket_path=socket_path,
                    job_id=job_id,
                    signum=signum,
                ),
            )
        except (OSError, ValueError):
            # ``OSError`` already covers ``ConnectionError`` and ``socket.timeout`` (G.ERR.09).
            self._release_remembered_cgroup(sandbox_id, job_id)
            return KillBackgroundJobResult(
                job_id=job_id,
                killed=False,
                reason="permission_denied",
                exit_code=job.exit_code,
            )

        self._release_remembered_cgroup(sandbox_id, job_id)
        reason = str(response.get("reason", "permission_denied"))
        killed = bool(response.get("killed", False))
        exit_code = response.get("exit_code")
        exit_code_int = exit_code if isinstance(exit_code, int) else job.exit_code
        await loop.run_in_executor(
            None,
            self._sync_background_job_blocking,
            sandbox_id,
            job,
        )
        return KillBackgroundJobResult(
            job_id=job_id,
            killed=killed,
            reason=reason,
            exit_code=exit_code_int,
        )

    def _disk_floor_result(self, sandbox_id: str) -> ExecResult | None:
        if not self._writable_binds_are_low(sandbox_id):
            return None
        return ExecResult(
            exit_code=1,
            stdout="",
            stderr=(
                "sandbox stopped the command because less than 1 GiB is free "
                "on the workspace filesystem"
            ),
        )

    def _writable_host_paths(self, sandbox_id: str) -> list[str]:
        paths: list[str] = []
        policy = self._runtime_policies.get(sandbox_id)
        if policy is not None:
            for mount in policy.filesystem_policy.bind_mounts:
                if mount.mode != "ro":
                    paths.append(mount.host_path)
        for entry in self._policy_binds.get(sandbox_id, []):
            host_path = entry.get("host_path")
            if isinstance(host_path, str) and host_path not in paths:
                paths.append(host_path)
        return paths

    def _writable_binds_are_low(self, sandbox_id: str) -> bool:
        return any_below_floor(self._writable_host_paths(sandbox_id))

    def _ensure_disk_watcher(self) -> None:
        """Watch writable binds until this process exits.

        The thread is a daemon of the sandbox server, not of the TUI. It
        starts once, on the first sandbox create.
        """
        if sys.platform == "win32" or self._disk_thread is not None:
            return
        self._disk_thread = threading.Thread(
            target=self._watch_disk_floor,
            name="jiuwenbox-disk-floor",
            daemon=True,
        )
        self._disk_thread.start()

    def _watch_disk_floor(self) -> None:
        while not self._disk_stop.wait(0.2):
            self._enforce_disk_floor()

    def _enforce_disk_floor(self) -> None:
        """Stop the writers of every sandbox whose writable binds are low.

        With a cgroup only the running commands are killed. Without one
        the whole sandbox is killed once its daemon is ready, and only once:
        the kill clears that readiness, which only a new create sets again.
        The manager then sees the sandbox stopped, and an exec made once
        space is back restarts it. Until then the pre-exec check refuses
        commands.
        """
        for sandbox_id in list(self._policy_binds):
            if not self._writable_binds_are_low(sandbox_id):
                continue
            handle = self._cgroup_handles.get(sandbox_id)
            if handle is not None:
                cgroup_module.kill_live_commands(handle)
            else:
                self._kill_sandbox_for_low_disk(sandbox_id)

    def _kill_sandbox_for_low_disk(self, sandbox_id: str) -> None:
        if not self._daemon_socket_ready.get(sandbox_id, False):
            return
        proc = self._processes.get(sandbox_id)
        if proc is None or proc.poll() is not None:
            return
        logger.warning(
            "Killing sandbox %s: less than 1 GiB is free on its writable binds "
            "and it has no cgroup to stop single commands",
            sandbox_id,
        )
        self._daemon_socket_ready[sandbox_id] = False
        _kill_sandbox_tree(proc.pid)

    def _start_guarded_proxy(self, sandbox_id: str) -> None:
        control_dir = self._control_dirs.get(sandbox_id)
        if control_dir is None:
            raise OSError("sandbox control directory is missing")
        self._close_guarded_proxy(sandbox_id)
        proxy = GuardedProxy()
        proxy.serve(control_dir / "guarded-proxy.sock")
        self._guarded_proxies[sandbox_id] = proxy

    def _close_guarded_proxy(self, sandbox_id: str) -> None:
        proxy = self._guarded_proxies.pop(sandbox_id, None)
        if proxy is not None:
            proxy.close()

    async def cleanup(self, sandbox_id: str) -> None:
        self._close_guarded_proxy(sandbox_id)
        await self.stop(sandbox_id)
        self._processes.pop(sandbox_id, None)
        self._socket_guards.pop(sandbox_id, None)
        policy_path = self._policy_paths.pop(sandbox_id, None)
        network_mode = self._network_modes.pop(sandbox_id, None)
        self._sandbox_ip_addresses.pop(sandbox_id, None)
        self._runtime_policies.pop(sandbox_id, None)
        self._policy_binds.pop(sandbox_id, None)
        self._seccomp_bpf.pop(sandbox_id, None)
        self._landlock_payloads.pop(sandbox_id, None)
        if network_mode is None and policy_path is not None and policy_path.exists():
            try:
                network_mode = self._load_policy(policy_path).network.mode
            except Exception:
                logger.warning(
                    "Failed to reload policy for sandbox %s during namespace cleanup",
                    sandbox_id,
                    exc_info=True,
                )

        if network_mode == NetworkMode.ISOLATED:
            namespace = self._netns_names.pop(
                sandbox_id,
                network_module.netns_name_for_sandbox(sandbox_id),
            )
            uplink_handle = self._uplink_handles.pop(sandbox_id, None)
            if uplink_handle is not None:
                network_module.teardown_network_uplink(uplink_handle)
            if network_module.namespace_exists(namespace):
                network_module.delete_named_namespace(namespace)
        else:
            self._netns_names.pop(sandbox_id, None)
            self._uplink_handles.pop(sandbox_id, None)
        self._remove_sandbox_host_firewall_rules(sandbox_id)

        directory_root = self._directory_roots.pop(sandbox_id, None)
        if directory_root is not None and directory_root.exists():
            shutil.rmtree(directory_root, ignore_errors=True)
        file_root = self._file_roots.pop(sandbox_id, None)
        if file_root is not None and file_root.exists():
            shutil.rmtree(file_root, ignore_errors=True)
        launcher_dir = self._launcher_dirs.pop(sandbox_id, None)
        if launcher_dir is not None and launcher_dir.exists():
            shutil.rmtree(launcher_dir, ignore_errors=True)
        control_dir = self._control_dirs.pop(sandbox_id, None)
        if control_dir is not None and control_dir.exists():
            shutil.rmtree(control_dir, ignore_errors=True)
        self._background_processes.pop(sandbox_id, None)
        self._daemon_socket_ready.pop(sandbox_id, None)
        self._fastpath_activated.discard(sandbox_id)
        # Runtime log files used to live here too; they were removed in
        # favour of the single ``audit.log`` written by ``AuditLogger``.
        # Nothing extra to clean up on this side any more.
