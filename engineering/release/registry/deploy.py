#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import hashlib
import json
from pathlib import Path
import re
import shlex
import subprocess

from remote import validate_spec


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['install', 'update', 'restart', 'backup', 'restore'])
    parser.add_argument('--host', required=True, help='SSH DNS hostname or IPv4 address')
    parser.add_argument('--user', default='root')
    parser.add_argument('--ssh-port', type=int, default=22)
    parser.add_argument('--identity')
    parser.add_argument('--spec', required=True)
    parser.add_argument('--bundle')
    parser.add_argument('--backup-file')
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', args.host) or not re.fullmatch(r'[a-z_][a-z0-9_-]*', args.user):
        parser.error('invalid SSH host or user')
    if not 1 <= args.ssh_port <= 65535:
        parser.error('invalid SSH port')
    if args.action in ('install', 'update') and not args.bundle:
        parser.error('bundle required for install/update')
    if args.action in ('backup', 'restore') and not args.backup_file:
        parser.error('backup-file required')
    spec = Path(args.spec)
    validate_spec(json.loads(spec.read_text()))
    ssh = ['ssh', '-p', str(args.ssh_port), '-o', 'BatchMode=yes']
    scp = ['scp', '-P', str(args.ssh_port), '-o', 'BatchMode=yes']
    if args.identity:
        ssh += ['-i', args.identity]
        scp += ['-i', args.identity]
    target = f'{args.user}@{args.host}'
    staging = subprocess.check_output(ssh + [target, 'mktemp -d /tmp/icode-verdaccio.XXXXXXXX'], text=True).strip()
    if not re.fullmatch(r'/tmp/icode-verdaccio\.[A-Za-z0-9]{8}', staging):
        raise RuntimeError('unexpected remote staging directory')
    try:
        for source, destination in [(Path(__file__).with_name('remote.py'), 'remote.py'), (spec, 'spec.json')]:
            subprocess.run(scp + [str(source), f'{target}:{staging}/{destination}'], check=True)
        command = ['python3', f'{staging}/remote.py', args.action, '--spec', f'{staging}/spec.json']
        if args.bundle:
            bundle = Path(args.bundle)
            with bundle.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            subprocess.run(scp + [str(bundle), f'{target}:{staging}/bundle.tar.gz'], check=True)
            command += ['--bundle', f'{staging}/bundle.tar.gz', '--sha256', digest]
        if args.backup_file:
            command += ['--backup-file', args.backup_file]
        subprocess.run(ssh + [target, shlex.join(command)], check=True)
    finally:
        subprocess.run(ssh + [target, shlex.join(['rm', '-rf', '--', staging])], check=True)


if __name__ == '__main__':
    main()
