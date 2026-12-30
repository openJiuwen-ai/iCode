#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

PATH = re.compile(r'(?:batches/[a-f0-9]{64}\.json(?:\.pending)?|releases/[A-Za-z0-9._/-]+|(?:client-)?sha256/[a-f0-9]{64})\Z')
MARKER = re.compile(r'[a-f0-9]{64}\.json\Z')


def revision(root):
    directory = root / 'batches'
    if directory.is_symlink():
        raise ValueError('Archive batch namespace link is not allowed')
    entries = os.listdir(directory) if directory.exists() else []
    if any(not re.fullmatch(r'[a-f0-9]{64}\.json(?:\.pending)?', name) for name in entries):
        raise ValueError('invalid batch marker name')
    names = sorted(name for name in entries if MARKER.fullmatch(name))
    return hashlib.sha256(json.dumps(names, separators=(',', ':')).encode()).hexdigest()


def regular(root, name):
    if not PATH.fullmatch(name) or any(part in {'', '.', '..'} for part in name.split('/')):
        raise ValueError(f'invalid Archive transfer path: {name}')
    current = root
    for part in Path(name).parts:
        current = current / part
        mode = current.lstat().st_mode
        if stat.S_ISLNK(mode):
            raise ValueError(f'Archive transfer link is not allowed: {name}')
    if not stat.S_ISREG(current.lstat().st_mode):
        raise ValueError(f'Archive transfer entry is not regular: {name}')
    return current


def serve(root, mode, expected):
    start = time.monotonic()
    lock = root / '.publish.lock'
    if not stat.S_ISREG(lock.lstat().st_mode):
        raise ValueError('Archive publication lock is not regular')
    with lock.open('rb') as handle:
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() - start >= 600:
                    raise TimeoutError('Archive publication lock wait exceeded 600 seconds')
                time.sleep(0.1)
        locked = time.monotonic()
        current = revision(root)
        if mode == 'hydrate' and current != expected:
            raise ValueError('Archive baseline changed after metadata snapshot; refresh the plan')
        if mode == 'snapshot':
            paths = []
            batches = root / 'batches'
            for directory in (batches, root / 'releases'):
                if directory.is_symlink():
                    raise ValueError('Archive namespace link is not allowed')
            if batches.exists():
                for name in os.listdir(batches):
                    if not re.fullmatch(r'[a-f0-9]{64}\.json(?:\.pending)?', name):
                        raise ValueError(f'invalid batch marker name: {name}')
                    paths.append(f'batches/{name}')
            releases = root / 'releases'
            if releases.exists():
                for directory, folders, files in os.walk(releases, followlinks=False):
                    for folder in folders:
                        if (Path(directory) / folder).is_symlink():
                            raise ValueError('Archive release directory link is not allowed')
                    for name in files:
                        if name in {'manifest.json', 'bom.json'}:
                            paths.append(str((Path(directory) / name).relative_to(root)))
        else:
            paths = sys.stdin.read().splitlines()
            if len(paths) != len(set(paths)):
                raise ValueError('duplicate requested Archive path')
        paths = sorted(paths)
        prepared = [(name, regular(root, name)) for name in paths]
        listed = time.monotonic()
        with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as archive:
            for name, source in prepared:
                info = archive.gettarinfo(str(source), arcname=name)
                with source.open('rb') as content:
                    archive.addfile(info, content)
        print(json.dumps({'phase': mode, 'lockWaitMs': round((locked - start) * 1000),
                          'metadataReadMs': round((listed - locked) * 1000),
                          'archiveWriteMs': round((time.monotonic() - listed) * 1000),
                          'files': len(prepared), 'payloadBytes': sum(path.stat().st_size for _, path in prepared),
                          'revision': current}), file=sys.stderr)


def receive(args):
    start = time.monotonic()
    requested = Path(args.list_file).read_text().splitlines() if args.action == 'hydrate' else []
    if any(not PATH.fullmatch(path) or any(part in {'', '.', '..'} for part in path.split('/')) for path in requested) or len(requested) != len(set(requested)):
        raise ValueError('invalid requested Archive paths')
    remote = Path(__file__).read_text()
    command = ['python3', '-c', remote, '--serve', args.root, args.action, args.revision or '']
    if not args.local:
        target = os.environ['ARCHIVE_TARGET']
        port = os.environ.get('ARCHIVE_PORT', '22')
        key = os.environ['ARCHIVE_KEY_FILE']
        known = os.environ['ARCHIVE_KNOWN_HOSTS_FILE']
        if not re.fullmatch(r'[A-Za-z0-9._-]+@[A-Za-z0-9.-]+', target) or not port.isdecimal() or not 1 <= int(port) <= 65535 or not re.fullmatch(r'/[A-Za-z0-9._/-]+', args.root):
            raise ValueError('invalid Archive SSH configuration')
        command = ['ssh', '-p', port, '-i', key, '-o', f'UserKnownHostsFile={known}', target,
                   ' '.join(shlex.quote(part) for part in command)]
    with tempfile.TemporaryDirectory(prefix='icode-archive-transfer-') as temporary:
        archive_file = Path(temporary) / 'payload.tar'
        with archive_file.open('wb') as output:
            process = subprocess.run(command, input=('\n'.join(requested) + '\n').encode() if requested else b'', stdout=output, stderr=subprocess.PIPE)
        transferred = time.monotonic()
        if process.returncode:
            raise RuntimeError(f'Archive {args.action} failed: {process.stderr.decode().strip()}')
        remote_stats = json.loads(process.stderr.decode().splitlines()[-1])
        if args.action == 'hydrate' and remote_stats['revision'] != args.revision:
            raise ValueError('Archive baseline changed after metadata snapshot')
        destination = Path(args.destination)
        extracted = Path(temporary) / 'extracted'
        extracted.mkdir()
        with tarfile.open(archive_file) as payload:
            members = payload.getmembers()
            names = [item.name for item in members]
            if any(not PATH.fullmatch(name) or any(part in {'', '.', '..'} for part in name.split('/')) or not item.isfile() for name, item in zip(names, members)):
                raise ValueError('invalid Archive transfer payload')
            if args.action == 'hydrate' and sorted(names) != sorted(requested):
                raise ValueError('Archive transfer omitted or added required files')
            if args.action == 'snapshot' and any(not (name.startswith('batches/') or name.startswith('releases/') and name.endswith(('/manifest.json', '/bom.json'))) for name in names):
                raise ValueError('invalid Archive metadata snapshot')
            if len(names) != len(set(names)):
                raise ValueError('duplicate Archive transfer entry')
            for item in members:
                target = extracted / item.name
                target.parent.mkdir(parents=True, exist_ok=True)
                with payload.extractfile(item) as source, target.open('xb') as output:
                    shutil.copyfileobj(source, output)
        for name in names:
            target = destination / name
            if target.exists() or target.is_symlink():
                raise ValueError(f'Archive transfer would overwrite: {name}')
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(extracted / name, target)
        ended = time.monotonic()
        local_revision = revision(destination) if args.action == 'snapshot' else args.revision
        if local_revision != remote_stats['revision']:
            raise ValueError('Archive metadata snapshot revision mismatch')
        print(json.dumps({**remote_stats, 'transferBytes': archive_file.stat().st_size,
                          'transferMs': round((transferred - start) * 1000),
                          'extractMs': round((ended - transferred) * 1000)}))


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == '--serve':
        serve(Path(sys.argv[2]), sys.argv[3], sys.argv[4])
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['snapshot', 'hydrate'])
    parser.add_argument('root')
    parser.add_argument('destination')
    parser.add_argument('--list-file')
    parser.add_argument('--revision')
    parser.add_argument('--local', action='store_true')
    args = parser.parse_args()
    if args.action == 'hydrate' and (not args.list_file or not re.fullmatch(r'[a-f0-9]{64}', args.revision or '')):
        parser.error('hydrate requires --list-file and --revision')
    receive(args)


if __name__ == '__main__':
    main()
