#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import ctypes
import os
import sys
from pathlib import Path

CLONE_NEWNS = 0x00020000
CLONE_NEWUSER = 0x10000000

MS_RDONLY = 1
MS_NOSUID = 2
MS_NODEV = 4
MS_NOEXEC = 8
MS_REMOUNT = 32
MS_NOATIME = 1024
MS_NODIRATIME = 2048
MS_BIND = 4096
MS_REC = 16384
MS_PRIVATE = 1 << 18
MS_RELATIME = 1 << 21
PRESERVED_MOUNT_FLAGS = MS_NOSUID | MS_NODEV | MS_NOEXEC | MS_NOATIME | MS_NODIRATIME | MS_RELATIME


def _libc():
    return ctypes.CDLL('libc.so.6', use_errno=True)


def _check(rc, action):
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, f'{action}: {os.strerror(err)}')


def exec_with_readonly_worktree(root, command, writable_subdirs=('coverage',)):
    if sys.platform != 'linux':
        raise RuntimeError('Read-only worktree mount isolation is only supported on Linux')
    resolved_root = Path(root).resolve()
    if not resolved_root.is_dir():
        raise FileNotFoundError(f'Repository root does not exist: {resolved_root}')
    writable_paths = []
    for subdir in writable_subdirs:
        target = (resolved_root / subdir).resolve()
        if target != resolved_root and resolved_root not in target.parents:
            raise ValueError(f'Writable subdir must stay inside repository root: {subdir}')
        target.mkdir(parents=True, exist_ok=True)
        writable_paths.append(target)

    preserved = os.statvfs(resolved_root).f_flag & PRESERVED_MOUNT_FLAGS
    euid, egid = os.geteuid(), os.getegid()
    libc = _libc()
    if euid == 0:
        _check(libc.unshare(CLONE_NEWNS), 'unshare(CLONE_NEWNS)')
    else:
        _check(libc.unshare(CLONE_NEWUSER | CLONE_NEWNS), 'unshare(CLONE_NEWUSER|CLONE_NEWNS)')
        Path('/proc/self/setgroups').write_text('deny\n', encoding='ascii')
        Path('/proc/self/uid_map').write_text(f'{euid} {euid} 1\n', encoding='ascii')
        Path('/proc/self/gid_map').write_text(f'{egid} {egid} 1\n', encoding='ascii')

    _check(libc.mount(None, b'/', None, MS_REC | MS_PRIVATE, None), 'mount(/, MS_PRIVATE)')
    broot = os.fsencode(resolved_root)
    _check(libc.mount(broot, broot, None, MS_BIND | MS_REC, None), f'mount({resolved_root}, MS_BIND)')
    for target in writable_paths:
        btarget = os.fsencode(target)
        _check(libc.mount(btarget, btarget, None, MS_BIND, None), f'mount({target}, MS_BIND)')
    _check(
        libc.mount(None, broot, None, preserved | MS_BIND | MS_REMOUNT | MS_RDONLY, None),
        f'mount({resolved_root}, MS_RDONLY)',
    )
    os.chdir(resolved_root)
    os.execvp(command[0], command)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Run a command with the repository root mounted read-only.')
    parser.add_argument('--root', required=True, help='Absolute or relative path to the repository root')
    parser.add_argument('--writable', action='append', default=None,
                        help='Repository-relative subdirectory kept writable (default: coverage)')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = list(args.command)
    if command and command[0] == '--':
        command = command[1:]
    if not command:
        parser.error('command after -- is required')
    writable = tuple(args.writable) if args.writable is not None else ('coverage',)
    exec_with_readonly_worktree(args.root, command, writable)


if __name__ == '__main__':
    main()
