# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Homes that ``bind_root_entries`` reaches around its name exclusion stay covered.

On Fedora Silverblue ``/home`` is a symlink to ``var/home``: excluding the
``home`` entry leaves the account visible through ``/var``. The argv checks
build ``BwrapConfig`` and read ``to_args``; the last test runs the argv under
a real bubblewrap when this host can start one.
"""

from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from tests.support.symlinks import symlink_or_skip
from tests.support.waiting import ENGINE_TURN_TIMEOUT

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the sandbox engine runs on POSIX hosts")


def _cover(argv: list[str], path: str) -> list[str]:
    """The arguments from ``--tmpfs path`` through its ``--remount-ro path``."""
    start = next(index for index in range(len(argv) - 1) if argv[index : index + 2] == ["--tmpfs", path])
    end = next(index for index in range(start, len(argv) - 1) if argv[index : index + 2] == ["--remount-ro", path])
    return argv[start : end + 2]


def _tmpfs_paths(argv: list[str]) -> list[str]:
    return [argv[index + 1] for index, flag in enumerate(argv[:-1]) if flag == "--tmpfs"]


def _has(argv: list[str], *triple: str) -> bool:
    return triple in zip(argv, argv[1:], argv[2:], strict=False)


def _silverblue(tmp_path: Path) -> tuple[str, str, str]:
    """``var``, ``var/home`` and an account home with a key, all real paths."""
    var = tmp_path / "var"
    home = var / "home" / "user"
    (home / ".ssh").mkdir(parents=True)
    (home / ".ssh" / "id_ed25519").write_text("private\n", encoding="utf-8")
    (home / "proj").mkdir()
    (home / "proj" / "notes.txt").write_text("work\n", encoding="utf-8")
    return os.path.realpath(var), os.path.realpath(var / "home"), os.path.realpath(home)


def test_a_root_entry_showing_an_excluded_home_target_gets_it_covered(tmp_path: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var, homes, _home = _silverblue(tmp_path)
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(var, var)],
        enumerated_ro_binds=[(var, var)],
        withheld_host_dirs=[homes],
    )
    argv = config.to_args()
    assert _cover(argv, homes) == ["--tmpfs", homes, "--remount-ro", homes]
    assert argv.index("--tmpfs") > max(index for index, flag in enumerate(argv) if flag == "--ro-bind")


def test_only_enumerated_root_entries_are_covered(tmp_path: Path) -> None:
    """A bind the policy names, rather than one ``bind_root_entries`` expanded, is what the user asked for."""
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var, homes, _home = _silverblue(tmp_path)
    config = BwrapConfig(command=["true"], ro_binds=[(var, var)], withheld_host_dirs=[homes])
    assert _tmpfs_paths(config.to_args()) == []


def test_a_workspace_inside_the_covered_home_is_mounted_again_on_top(tmp_path: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var, homes, home = _silverblue(tmp_path)
    workspace = os.path.join(home, "proj")
    git = os.path.join(workspace, ".git")
    os.mkdir(git)
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(var, var), (git, git)],
        rw_binds=[(workspace, workspace)],
        enumerated_ro_binds=[(var, var)],
        withheld_host_dirs=[homes, home],
    )
    cover = _cover(config.to_args(), homes)
    assert _tmpfs_paths(cover) == [homes]
    assert _has(cover, "--bind", workspace, workspace)
    assert _has(cover, "--ro-bind", git, git)
    assert cover.index(workspace) < cover.index(git)
    assert not _has(cover, "--ro-bind", var, var)


def test_a_workspace_that_is_the_home_keeps_its_hidden_directory_covered(tmp_path: Path) -> None:
    """iCode started in the home: the home is the workspace, its config directory stays hidden."""
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var, homes, home = _silverblue(tmp_path)
    chrys = os.path.join(home, ".chrys")
    os.mkdir(chrys)
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(var, var)],
        rw_binds=[(home, home)],
        enumerated_ro_binds=[(var, var)],
        hidden_host_dirs=[chrys],
        withheld_host_dirs=[homes, home],
    )
    argv = config.to_args()
    assert _tmpfs_paths(argv) == [homes, chrys]
    cover = _cover(argv, homes)
    assert _has(cover, "--bind", home, home)
    assert cover.index(home) < cover.index(chrys)
    assert _cover(cover, chrys) == ["--tmpfs", chrys, "--remount-ro", chrys]


def test_a_home_that_is_a_root_entry_and_the_workspace_stays_the_workspace(tmp_path: Path) -> None:
    """HOME and the workspace are one directory under ``/`` (``/workspace``): its bind equals the enumerated one."""
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    home = os.path.realpath(tmp_path / "workspace")
    chrys = os.path.join(home, ".chrys")
    os.makedirs(chrys)
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(home, home)],
        rw_binds=[(home, home)],
        enumerated_ro_binds=[(home, home)],
        hidden_host_dirs=[chrys],
        withheld_host_dirs=[home],
    )
    argv = config.to_args()
    assert _tmpfs_paths(argv) == [chrys]
    assert _has(argv, "--bind", home, home)
    assert not _has(argv, "--ro-bind", home, home)


def test_a_home_inside_a_workspace_that_is_a_root_entry_stays_visible(tmp_path: Path) -> None:
    """The workspace ``/data`` holds the home ``/data/user``: the workspace bind shows it, not an enumerated one."""
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    data = os.path.realpath(tmp_path / "data")
    home = os.path.join(data, "user")
    os.makedirs(home)
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(data, data)],
        rw_binds=[(data, data)],
        enumerated_ro_binds=[(data, data)],
        withheld_host_dirs=[home],
    )
    assert _tmpfs_paths(config.to_args()) == []


def test_a_hidden_directory_only_the_covered_entry_showed_needs_no_cover_of_its_own(tmp_path: Path) -> None:
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var, homes, home = _silverblue(tmp_path)
    chrys = os.path.join(home, ".chrys")
    os.mkdir(chrys)
    workspace = os.path.join(home, "proj")
    config = BwrapConfig(
        command=["true"],
        ro_binds=[(var, var)],
        rw_binds=[(workspace, workspace)],
        enumerated_ro_binds=[(var, var)],
        hidden_host_dirs=[chrys],
        withheld_host_dirs=[homes],
    )
    argv = config.to_args()
    assert _tmpfs_paths(argv) == [homes]
    assert _has(_cover(argv, homes), "--bind", workspace, workspace)


def test_the_runtime_withholds_excluded_symlink_targets_and_its_own_home(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from jiuwenbox.models.policy import BindRootEntries, FilesystemPolicy, SecurityPolicy
    from jiuwenbox.server.runtime import process as process_module

    root = tmp_path / "root"
    (root / "var" / "home").mkdir(parents=True)
    (root / "var" / "roothome").mkdir()
    (root / "srv").mkdir()
    symlink_or_skip(root / "home", Path("var/home"), target_is_directory=True)
    symlink_or_skip(root / "root", Path("var/roothome"), target_is_directory=True)
    symlink_or_skip(root / "opt", Path("srv"), target_is_directory=True)
    symlink_or_skip(root / "run", Path("missing"), target_is_directory=True)
    account = tmp_path / "accounts" / "svc"
    account.mkdir(parents=True)
    monkeypatch.setattr(process_module, "_control_socket_user_home", lambda: account)
    policy = SecurityPolicy(
        filesystem_policy=FilesystemPolicy(
            bind_root_entries=[
                BindRootEntries(host_root=str(root), sandbox_path=str(root), exclude=["home", "ro*", "run"]),
                BindRootEntries(host_root=str(tmp_path / "gone"), sandbox_path="/gone"),
            ],
        ),
    )
    assert process_module._withheld_host_dirs(policy) == [
        os.path.realpath(root / "var" / "home"),
        os.path.realpath(root / "var" / "roothome"),
        os.path.realpath(account),
    ]


def test_the_runtime_covers_a_silverblue_home_in_the_sandbox_it_builds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from jiuwenbox.models.policy import BindMount, BindRootEntries, FilesystemPolicy, NamespacePolicy, SecurityPolicy
    from jiuwenbox.server.runtime import process as process_module
    from jiuwenbox.server.runtime.process import ProcessRuntime

    root = Path(os.path.realpath(tmp_path)) / "root"
    (root / "var" / "home" / "user" / "proj").mkdir(parents=True)
    symlink_or_skip(root / "home", Path("var/home"), target_is_directory=True)
    homes = os.path.realpath(root / "var" / "home")
    workspace = os.path.join(homes, "user", "proj")
    monkeypatch.setattr(process_module, "_control_socket_user_home", lambda: Path(homes) / "user")
    monkeypatch.setattr(process_module, "JIUWENBOX_HOME", tmp_path / "missing-engine-home")
    policy = SecurityPolicy(
        namespace=NamespacePolicy(user=True),
        filesystem_policy=FilesystemPolicy(
            bind_root_entries=[BindRootEntries(host_root=str(root), sandbox_path=str(root), exclude=["home"])],
            bind_mounts=[BindMount(host_path=workspace, sandbox_path=workspace, mode="rw")],
        ),
    )
    argv = ProcessRuntime()._build_sandbox_bwrap_args(
        "box",
        policy,
        ["true"],
        workdir=None,
        sandbox_env=None,
        netns_attached=False,
        seccomp_fd=None,
    )
    var_location = os.path.join(str(root), "var")
    assert _has(argv, "--ro-bind", str(root / "var"), var_location)
    covered = os.path.join(var_location, "home")
    assert covered in _tmpfs_paths(argv)
    assert _has(_cover(argv, covered), "--bind", workspace, workspace)


def test_the_runtime_keeps_a_workspace_that_is_its_home_and_a_root_entry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from jiuwenbox.models.policy import BindMount, BindRootEntries, FilesystemPolicy, NamespacePolicy, SecurityPolicy
    from jiuwenbox.server.runtime import process as process_module
    from jiuwenbox.server.runtime.process import ProcessRuntime

    root = Path(os.path.realpath(tmp_path)) / "root"
    workspace = root / "workspace"
    (workspace / "src").mkdir(parents=True)
    monkeypatch.setattr(process_module, "_control_socket_user_home", lambda: workspace)
    monkeypatch.setattr(process_module, "JIUWENBOX_HOME", tmp_path / "missing-engine-home")
    policy = SecurityPolicy(
        namespace=NamespacePolicy(user=True),
        filesystem_policy=FilesystemPolicy(
            bind_root_entries=[BindRootEntries(host_root=str(root), sandbox_path=str(root))],
            bind_mounts=[BindMount(host_path=str(workspace), sandbox_path=str(workspace), mode="rw")],
        ),
    )
    argv = ProcessRuntime()._build_sandbox_bwrap_args(
        "box",
        policy,
        ["true"],
        workdir=None,
        sandbox_env=None,
        netns_attached=False,
        seccomp_fd=None,
    )
    assert _has(argv, "--bind", str(workspace), str(workspace))
    assert str(workspace) not in _tmpfs_paths(argv)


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


def test_under_real_bubblewrap_the_home_is_empty_but_the_workspace_works(tmp_path: Path) -> None:
    from jiuwenbox.models.policy import BindRootEntries
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    var, homes, home = _silverblue(tmp_path)
    workspace = os.path.join(home, "proj")
    key = os.path.join(home, ".ssh", "id_ed25519")

    def _argv(command: list[str], withheld: list[str]) -> list[str]:
        config = BwrapConfig(
            command=command,
            unshare_net=False,
            unshare_ipc=False,
            unshare_cgroup=False,
            unshare_uts=False,
        )
        # The system the way the shipped policy mounts it, so the shell runs.
        BwrapConfig._apply_bind_root_entries(
            config,
            BindRootEntries(host_root="/", sandbox_path="/", exclude=["run", "tmp", "home", "root"]),
        )
        config.ro_binds.append((var, var))
        config.enumerated_ro_binds.append((var, var))
        config.rw_binds.append((workspace, workspace))
        config.withheld_host_dirs = withheld
        return config.to_args()

    if not _bwrap_runs(_argv(["test", "-f", key], [])):
        pytest.skip("bubblewrap cannot start a sandbox on this host")
    script = "; ".join(
        [
            f"ls -A {shlex.quote(homes)}",
            f"ls -A {shlex.quote(home)}",
            f"cat {shlex.quote(os.path.join(workspace, 'notes.txt'))}",
            f"echo made > {shlex.quote(os.path.join(workspace, 'made.txt'))}",
            f"test -e {shlex.quote(key)} && echo KEY-VISIBLE",
            f"echo x > {shlex.quote(os.path.join(home, 'planted'))} 2>/dev/null && echo PLANTED",
            "true",
        ]
    )
    run = subprocess.run(
        _argv(["sh", "-c", script], [homes, home]),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=ENGINE_TURN_TIMEOUT,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    assert run.stdout.splitlines() == ["user", "proj", "work"]
    assert Path(workspace, "made.txt").read_text(encoding="utf-8") == "made\n"
    assert not Path(home, "planted").exists()
    assert Path(key).read_text(encoding="utf-8") == "private\n"


def test_under_real_bubblewrap_a_workspace_that_is_the_home_and_a_root_entry_works(tmp_path: Path) -> None:
    from jiuwenbox.models.policy import BindRootEntries
    from jiuwenbox.supervisor.bwrap import BwrapConfig

    home = os.path.realpath(tmp_path / "workspace")
    os.makedirs(home)
    Path(home, "app.py").write_text("print('project')\n", encoding="utf-8")

    def _argv(command: list[str]) -> list[str]:
        config = BwrapConfig(
            command=command,
            unshare_net=False,
            unshare_ipc=False,
            unshare_cgroup=False,
            unshare_uts=False,
        )
        BwrapConfig._apply_bind_root_entries(
            config,
            BindRootEntries(host_root="/", sandbox_path="/", exclude=["run", "tmp", "home", "root"]),
        )
        config.ro_binds.append((home, home))
        config.enumerated_ro_binds.append((home, home))
        config.rw_binds.append((home, home))
        config.withheld_host_dirs = [home]
        return config.to_args()

    if not _bwrap_runs(_argv(["true"])):
        pytest.skip("bubblewrap cannot start a sandbox on this host")
    run = subprocess.run(
        _argv(["sh", "-c", f"cd {shlex.quote(home)} && cat app.py && echo made > made.txt"]),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=ENGINE_TURN_TIMEOUT,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    assert run.stdout == "print('project')\n"
    assert Path(home, "made.txt").read_text(encoding="utf-8") == "made\n"
