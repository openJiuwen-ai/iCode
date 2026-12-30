#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Archive retention. Stdlib only; inventories and errors never become empty data."""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

DAY = 86400
SYNC_LOCK_GRACE = 60
RELEASES_DIRECTORY = 'releases'
VERSION = re.compile(r'\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?')
HASH = re.compile(r'[a-f0-9]{64}')
COMPONENT = re.compile(r'[a-z0-9][a-z0-9-]{0,127}')


def read_json(path):
    return json.loads(Path(path).read_text())


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.new')
    with temporary.open('w') as output:
        json.dump(value, output, indent=2)
        output.flush()
        os.fsync(output.fileno())
    temporary.replace(path)


def files(root):
    if not root.is_dir() or root.is_symlink():
        raise ValueError(f'Invalid archive directory: {root}')
    for parent, directories, names in os.walk(root):
        for name in directories + names:
            path = Path(parent) / name
            mode = path.lstat().st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise ValueError(f'Unsupported archive entry: {path}')
        for name in names:
            yield Path(parent) / name


def references(value, operational=False):
    versions, hashes = set(), set()
    def walk(item, field=None):
        if isinstance(item, dict):
            for key, child in item.items():
                walk(child, key)
        elif isinstance(item, list):
            for child in item:
                walk(child, field)
        elif isinstance(item, str):
            if VERSION.fullmatch(item):
                versions.add(item)
            if '@' in item and VERSION.fullmatch(item.rsplit('@', 1)[1]):
                versions.add(item.rsplit('@', 1)[1])
            if not operational or field in ('sha256', 'previousSha256', 'image'):
                hashes.update(re.findall(r'(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])', item))
    walk(value)
    return versions, hashes


def collect(deployment_root=Path('/opt/icode-teams'), state_root=Path('/var/lib/icode-teams')):
    versions, hashes = set(), set()
    counts = {}
    for environment in ('prod', 'test'):
        state = read_json(state_root / environment / 'control/server.json')
        count = 0
        for field in ('nodes', 'rollouts', 'featureRollouts', 'serverDeployments', 'hostDeployments'):
            if not isinstance(state[field], list):
                raise ValueError(f'Invalid {environment} {field}')
            v, h = references(state[field], operational=True); versions.update(v); hashes.update(h)
            count += len(state[field])
        active = read_json(state_root / environment / 'business/server-components/active.json')
        if not isinstance(active, list):
            raise ValueError(f'Invalid {environment} Service component state')
        v, h = references(active, operational=True); versions.update(v); hashes.update(h)
        env_lines = (deployment_root / environment / 'stack.env').read_text().splitlines()
        catalogs = [line.split('=', 1)[1] for line in env_lines if line.startswith('ICODE_RELEASE_ROOT=')]
        if len(catalogs) != 1 or not Path(catalogs[0]).is_absolute():
            raise ValueError(f'Invalid {environment} release catalog configuration')
        for path in files(Path(catalogs[0])):
            if path.suffix == '.json':
                v, h = references(read_json(path)); versions.update(v); hashes.update(h)
        deployments = deployment_root / environment / 'deployments'
        current = (deployment_root / environment / 'current').resolve(strict=True)
        if current.parent != deployments.resolve(strict=True):
            raise ValueError(f'Invalid {environment} current deployment')
        for directory in deployments.iterdir():
            if not directory.is_dir() or directory.is_symlink() or not VERSION.fullmatch(directory.name):
                raise ValueError(f'Unfinished or invalid deployment: {directory}')
            metadata = read_json(directory / 'server-install.json')
            if not VERSION.fullmatch(metadata['version']):
                raise ValueError('Invalid installed release version')
            versions.add(directory.name)
            for path in files(directory):
                if path.suffix == '.json':
                    v, h = references(read_json(path)); versions.update(v); hashes.update(h)
        counts[environment] = count
    return {'schema': 1, 'observed_at': time.time(), 'environments': counts,
            'versions': sorted(versions), 'hashes': sorted(hashes)}


def checked_roots(snapshot, now):
    if snapshot['schema'] != 1 or set(snapshot['environments']) != {'prod', 'test'}:
        raise ValueError('Both deployment environments must be inventoried')
    if not 0 <= now - snapshot['observed_at'] <= 300:
        raise ValueError('Deployment references are stale or from the future')
    versions, hashes = snapshot['versions'], snapshot['hashes']
    if not isinstance(versions, list) or not all(isinstance(v, str) and VERSION.fullmatch(v) for v in versions):
        raise ValueError('Invalid protected versions')
    if not isinstance(hashes, list) or not all(isinstance(h, str) and HASH.fullmatch(h) for h in hashes):
        raise ValueError('Invalid protected hashes')
    return set(versions), set(hashes)


def inventory(root, directory_root=None):
    entries = {}
    directory_root = root / 'releases' if directory_root is None else directory_root
    for component in directory_root.iterdir():
        if not component.is_dir() or component.is_symlink() or not COMPONENT.fullmatch(component.name):
            raise ValueError(f'Invalid component directory: {component}')
        for directory in component.iterdir():
            if not directory.is_dir() or directory.is_symlink() or not VERSION.fullmatch(directory.name):
                raise ValueError(f'Unfinished or invalid release: {directory}')
            paths = list(files(directory))
            documents = [read_json(p) for p in paths if p.suffix == '.json']
            if not documents:
                raise ValueError(f'Release metadata missing: {directory}')
            versions, hashes = references(documents)
            manifest = directory / 'manifest.json'
            if manifest.exists():
                metadata = read_json(manifest)
                if 'artifact' in metadata:
                    artifact = metadata['artifact']
                    digest = metadata['sha256']
                    if not isinstance(artifact, str) or Path(artifact).name != artifact or not HASH.fullmatch(digest):
                        raise ValueError(f'Invalid artifact manifest: {manifest}')
                    if not (directory / artifact).is_file() or not (root / 'sha256' / digest).is_file():
                        raise ValueError(f'Missing published artifact: {manifest}')
            dependencies = set()
            for document in documents:
                if not isinstance(document, dict):
                    raise ValueError(f'Invalid release document: {directory}')
                if 'dependencies' in document:
                    deps = document['dependencies']
                    if not isinstance(deps, list) or not all(isinstance(d, dict) and
                            COMPONENT.fullmatch(d.get('componentId', '')) and
                            VERSION.fullmatch(d.get('version', '')) for d in deps):
                        raise ValueError(f'Unsupported dependency contract: {directory}')
                    dependencies.update(d['componentId'] for d in deps)
            entries[f'{component.name}/{directory.name}'] = {
                'path': directory, 'component': component.name, 'version': directory.name,
                'mtime': max([directory.stat().st_mtime] + [p.stat().st_mtime for p in paths]),
                'versions': versions, 'hashes': hashes, 'dependencies': dependencies,
            }
    return entries


def publication_groups(root):
    groups = {}
    for namespace in ('batches', '.storage/retired-batches'):
        directory = root / namespace
        if directory.is_symlink():
            raise ValueError('Publication marker directory is a link')
        if not directory.exists():
            continue
        for path in directory.iterdir():
            if path.name.endswith('.json.pending'):
                continue
            if not re.fullmatch(r'[a-f0-9]{64}\.json', path.name) or path.is_symlink() or not path.is_file():
                raise ValueError('Invalid publication batch marker')
            content = path.read_bytes()
            if hashlib.sha256(content).hexdigest() != path.stem:
                raise ValueError('Publication batch checksum mismatch')
            batch = json.loads(content)
            if batch.get('schemaVersion') != 1 or not VERSION.fullmatch(batch.get('version', '')) or not isinstance(batch.get('components'), list) or not batch['components'] and not batch.get('combination') or any(not isinstance(c, str) or not re.fullmatch(r'(?:features/)?[a-z0-9][a-z0-9-]{0,127}', c) for c in batch['components']):
                raise ValueError('Invalid publication batch')
            component_versions = batch.get('componentVersions', {})
            if not isinstance(component_versions, dict) or any(component not in batch['components'] or not VERSION.fullmatch(value) for component, value in component_versions.items()):
                raise ValueError('Invalid publication component versions')
            members = {f"{component}/{component_versions.get(component, batch['version'])}" for component in batch['components']}
            combination = batch.get('combination')
            if combination is not None:
                if not isinstance(combination, dict) or not isinstance(combination.get('members'), list) or not combination['members']:
                    raise ValueError('Invalid release combination')
                for member in combination['members']:
                    if not isinstance(member, dict) or not isinstance(member.get('componentId'), str) or not COMPONENT.fullmatch(member['componentId']) or not isinstance(member.get('version'), str) or not VERSION.fullmatch(member['version']):
                        raise ValueError('Invalid release combination member')
                    members.add(f"{member['componentId']}/{member['version']}")
            if path.name in groups:
                raise ValueError('Publication batch is both live and retired')
            groups[path.name] = members
    return groups


def plan(root, snapshot, state, now):
    protected, external_hashes = checked_roots(snapshot, now)
    entries = inventory(root)
    retired_root = root / '.storage/retired'
    retired = inventory(root, retired_root) if retired_root.exists() else {}
    if set(entries) & set(retired):
        raise ValueError('Release exists in both live and retired catalogs')
    entries.update(retired)
    retired_at = {}
    for key in retired:
        stamp = read_json(root / '.storage/tombstones' / key / 'deleted.json')['retired_at']
        if not isinstance(stamp, (int, float)) or not 0 <= stamp <= now:
            raise ValueError('Invalid release retirement time')
        retired_at[key] = stamp
    batches = publication_groups(root)
    keep = set()
    for name, members in batches.items():
        marker = root / 'batches' / name
        if marker.exists() and read_json(marker).get('combination') is not None:
            if not members <= set(entries):
                raise ValueError('Committed combination references a missing release')
            keep.update(members)
    for component in {e['component'] for e in entries.values()}:
        stable = sorted([k for k, e in entries.items() if e['component'] == component and '-' not in e['version']],
                        key=lambda k: tuple(map(int, entries[k]['version'].split('.'))), reverse=True)
        keep.update(stable[:3])
    for key, entry in entries.items():
        age_limit = (7 if '-' in entry['version'] else 30) * DAY
        if entry['version'] in protected or entry['hashes'] & external_hashes or now - entry['mtime'] < age_limit:
            keep.add(key)
    while True:
        versions = set(protected)
        dependency_components = set()
        hashes = set(external_hashes)
        for key in keep:
            versions.update(entries[key]['versions'])
            hashes.update(entries[key]['hashes'])
            dependency_components.update(entries[key]['dependencies'])
        expanded = keep | {k for k, e in entries.items() if e['version'] in versions
                           or e['component'] in dependency_components or e['hashes'] & hashes}
        for members in batches.values():
            if members & expanded:
                expanded.update(members & set(entries))
        if expanded == keep:
            break
        keep = expanded
    candidates = sorted(set(entries) - keep)
    previous = state['candidates']
    pending = {f'release:{key}': previous.get(f'release:{key}', now) for key in candidates}
    retire_releases = [key for key in candidates if key not in retired and now - pending[f'release:{key}'] >= 7 * DAY]
    delete_releases = [key for key in candidates if key in retired and now - retired_at[key] >= 7 * DAY]
    for members in batches.values():
        if not members <= set(retire_releases) | set(retired):
            retire_releases = [key for key in retire_releases if key not in members]
        if not members <= set(delete_releases):
            delete_releases = [key for key in delete_releases if key not in members]
    referenced_hashes = set(external_hashes)
    for entry in entries.values():
        referenced_hashes.update(entry['hashes'])
    if (root / 'install').exists():
        for path in files(root / 'install'):
            referenced_hashes.update(match.decode('ascii') for match in
                                     re.findall(rb'(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])', path.read_bytes()))
    blobs = list(files(root / 'sha256'))
    delete_blobs = []
    for blob in blobs:
        if blob.parent != root / 'sha256' or not HASH.fullmatch(blob.name):
            raise ValueError(f'Invalid blob: {blob}')
        if blob.name not in referenced_hashes and blob.stat().st_nlink == 1:
            key = f'blob:{blob.name}'
            pending[key] = previous.get(key, now)
            if now - pending[key] >= 7 * DAY and now - blob.stat().st_mtime >= 7 * DAY:
                delete_blobs.append(blob.name)
    for started in pending.values():
        if not isinstance(started, (int, float)) or not 0 <= started <= now:
            raise ValueError('Invalid candidate observation time')
    disk = shutil.disk_usage(root)
    used_percent = round(disk.used / disk.total * 100, 2)
    unique = {}
    for p in files(root):
        s = p.stat(); unique[(s.st_dev, s.st_ino)] = s.st_blocks * 512
    return {'observed_at': now, 'disk_used_percent': used_percent, 'disk_free_bytes': disk.free,
            'level': 'critical' if used_percent >= 85 else 'warning' if used_percent >= 70 else 'ok',
            'archive_allocated_bytes': sum(unique.values()), 'kept_releases': sorted(keep),
            'candidate_releases': candidates, 'delete_releases': delete_releases,
            'retire_releases': retire_releases, 'restore_releases': sorted(set(retired) & keep),
            'delete_blobs': delete_blobs, 'candidates': pending,
            'reclaimable_blob_bytes': sum((root / 'sha256' / h).stat().st_size for h in delete_blobs)}


@contextlib.contextmanager
def archive_lock(root, name='.publish.lock'):
    with (root / name).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def execute(root, report, now):
    batches = publication_groups(root)
    for name, members in batches.items():
        source = root / 'batches' / name
        if members & set(report['retire_releases']) and source.exists():
            destination = root / '.storage/retired-batches' / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            source.rename(destination)
    for key in report['restore_releases']:
        target = root / 'releases' / key
        target.parent.mkdir(parents=True, exist_ok=True)
        (root / '.storage/retired' / key).rename(target)
    for name, members in batches.items():
        source = root / '.storage/retired-batches' / name
        if source.exists() and members <= set(report['kept_releases']) and all((root / 'releases' / member).is_dir() for member in members):
            source.rename(root / 'batches' / name)
    for key in report['retire_releases']:
        atomic_json(root / '.storage/tombstones' / key / 'deleted.json', {'retired_at': now})
        target = root / '.storage/retired' / key
        target.parent.mkdir(parents=True, exist_ok=True)
        (root / 'releases' / key).rename(target)
    for key in report['delete_releases']:
        directory = root / '.storage/retired' / key
        atomic_json(root / '.storage/tombstones' / key / 'deleted.json', {'deleted_at': now})
        shutil.rmtree(directory)
    for name, members in batches.items():
        if members <= set(report['delete_releases']):
            (root / '.storage/retired-batches' / name).unlink()
    for digest in report['delete_blobs']:
        (root / 'sha256' / digest).unlink()
    atomic_json(root / '.storage/state.json', {'schema': 1, 'candidates': report['candidates']})


def staging_plan(parent, now):
    removable, unfinished = [], []
    for directory in parent.glob('icode-artifacts-*'):
        if not re.fullmatch(r'icode-artifacts-\d+-\d+', directory.name):
            continue
        list(files(directory))
        marker = directory / '.finished'
        if not marker.exists():
            unfinished.append(str(directory))
        elif now - marker.stat().st_mtime >= DAY:
            removable.append(str(directory))
    return {'delete_staging': removable, 'unfinished_staging': unfinished}


def ssh_args(config):
    return ['ssh', '-oBatchMode=yes', '-oConnectTimeout=10', '-oStrictHostKeyChecking=yes',
            '-oUserKnownHostsFile=' + config['known_hosts'], '-i', config['identity'],
            '-p', str(config['port']), config['target']]


def archive_signature(root):
    records = []
    for path in files(root):
        relative = str(path.relative_to(root))
        if relative in ('.publish.lock', '.maintenance.lock', '.storage/report.json'):
            continue
        info = path.stat()
        records.append((relative, info.st_ino, info.st_size, info.st_mtime_ns))
    return hashlib.sha256(json.dumps(sorted(records)).encode()).hexdigest()


def process_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def abandoned_sync_lock(lock):
    age = time.time() - lock.stat().st_mtime
    try:
        owner = json.loads((lock / 'owner.json').read_text(encoding='utf-8'))
    except FileNotFoundError:
        return age >= SYNC_LOCK_GRACE
    except json.JSONDecodeError:
        return age >= SYNC_LOCK_GRACE
    pid = owner.get('pid') if isinstance(owner, dict) else None
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return age >= SYNC_LOCK_GRACE
    return not process_alive(pid)


def acquire_sync_lock(chrys_root):
    releases = chrys_root / RELEASES_DIRECTORY
    releases.mkdir(parents=True, exist_ok=True)
    lock = releases / '.sync.lock'
    try:
        lock.mkdir()
    except FileExistsError:
        if not abandoned_sync_lock(lock):
            raise
        shutil.rmtree(lock)
        lock.mkdir()
    (lock / 'owner.json').write_text(json.dumps({'pid': os.getpid()}), encoding='utf-8')
    return lock


def chrys_archive_root(config):
    value = config.get('chrys_root')
    if not isinstance(value, str) or not value:
        raise ValueError('archive storage config requires chrys_root: the Chrys archive root whose '
                         'releases directory ICODE_CHRYS_ARCHIVE_ROOT names; see '
                         'engineering/release/archive/archive-storage.example.json')
    return Path(value)


def backup(root, chrys_root, peer):
    with tempfile.TemporaryDirectory(prefix='icode-archive-backup-') as temporary:
        target = Path(temporary) / 'archive.tar.gz'
        with archive_lock(root):
            lock = acquire_sync_lock(chrys_root)
            try:
                unique = {}
                for base in [root, chrys_root]:
                    for path in files(base):
                        info = path.stat(); unique[(info.st_dev, info.st_ino)] = info.st_size
                if shutil.disk_usage(temporary).free < sum(unique.values()) * 2 + 5 * 1024 ** 3:
                    raise ValueError('Insufficient local backup headroom')
                signature = archive_signature(root)
                subprocess.run(['tar', '--exclude=' + root.name + '/.publish.lock',
                                '--exclude=' + root.name + '/.maintenance.lock',
                                '--exclude=' + chrys_root.name + '/' + RELEASES_DIRECTORY + '/.sync.lock',
                                '-czf', str(target), '-C', str(root.parent), root.name,
                                '-C', str(chrys_root.parent), chrys_root.name], check=True, timeout=1800)
                if archive_signature(root) != signature:
                    raise ValueError('Archive changed while creating backup')
            finally:
                shutil.rmtree(lock)
        with target.open('rb') as source:
            digest = hashlib.file_digest(source, 'sha256').hexdigest()
        with target.open('rb') as source:
            completed = subprocess.run(ssh_args(peer) + ['backup'], stdin=source, capture_output=True,
                                       check=True, timeout=1800)
        receipt = json.loads(completed.stdout)
        if receipt['sha256'] != digest or receipt['bytes'] != target.stat().st_size:
            raise ValueError('Remote backup receipt does not match local archive')
        return {**receipt, 'archive_signature': signature}


def receive_backup(destination=Path('/var/backups/icode-artifacts')):
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (destination / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fd, temporary = tempfile.mkstemp(prefix='.upload-', dir=destination)
        digest, size = hashlib.sha256(), 0
        try:
            with os.fdopen(fd, 'wb') as output:
                while chunk := sys.stdin.buffer.read(1024 * 1024):
                    if shutil.disk_usage(destination).free - len(chunk) < 5 * 1024 ** 3:
                        raise ValueError('Backup destination must retain 5 GiB free')
                    output.write(chunk); digest.update(chunk); size += len(chunk)
                output.flush(); os.fsync(output.fileno())
            if not size:
                raise ValueError('Empty backup stream')
            subprocess.run(['gzip', '-t', temporary], check=True, timeout=600)
            subprocess.run(['tar', '-tzf', temporary], check=True, stdout=subprocess.DEVNULL, timeout=600)
            name = f'{time.time_ns()}-{digest.hexdigest()}.tar.gz'
            Path(temporary).replace(destination / name)
            backups = sorted([p for p in destination.glob('*.tar.gz')
                              if re.fullmatch(r'\d+-[a-f0-9]{64}\.tar\.gz', p.name)],
                             key=lambda p: int(p.name.split('-', 1)[0]), reverse=True)
            for old in backups[7:]:
                old.unlink()
            return {'file': name, 'sha256': digest.hexdigest(), 'bytes': size, 'retained': min(len(backups), 7)}
        finally:
            Path(temporary).unlink(missing_ok=True)


def maintain(config, apply=False):
    root = Path(config['root'])
    with archive_lock(root, '.maintenance.lock'):
        state_path = root / '.storage/state.json'
        try:
            state = read_json(state_path)
        except FileNotFoundError:
            state = {'schema': 1, 'candidates': {}}
        if state['schema'] != 1 or not isinstance(state['candidates'], dict):
            raise ValueError('Invalid GC state')
        receipt = None
        if apply:
            if config['writers_use_lock'] is not True:
                raise ValueError('All archive publishers must use the shared lock before enabling GC')
            completed = subprocess.run(ssh_args(config['peer']) + ['references'], capture_output=True,
                                       check=True, timeout=120)
            checked_roots(json.loads(completed.stdout), time.time())
            receipt = backup(root, chrys_archive_root(config), config['peer'])
        with archive_lock(root):
            if apply and archive_signature(root) != receipt['archive_signature']:
                raise ValueError('Archive changed during backup transfer; no deletion performed')
            completed = subprocess.run(ssh_args(config['peer']) + ['references'], capture_output=True,
                                       check=True, timeout=120)
            now = time.time()
            report = plan(root, json.loads(completed.stdout), state, now)
            report.update(staging_plan(Path(config['staging_root']), now))
            report['apply'] = apply
            if apply:
                report['backup'] = receipt
                execute(root, report, now)
                for directory in report['delete_staging']:
                    shutil.rmtree(directory)
            atomic_json(root / '.storage/report.json', report)
        print(json.dumps(report, indent=2))
        if report['level'] != 'ok':
            raise ValueError(f"Archive capacity {report['level']}: {report['disk_used_percent']}%")


def main():
    def terminate(_signal, _frame):
        raise SystemExit(143)
    signal.signal(signal.SIGTERM, terminate)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['maintain', 'peer', 'collect', 'backup'])
    parser.add_argument('--config', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if args.command == 'peer':
        command = os.environ['SSH_ORIGINAL_COMMAND']
        if command == 'references':
            result = collect()
        elif command == 'backup':
            result = receive_backup()
        else:
            raise ValueError('Unsupported Archive peer command')
        print(json.dumps(result))
    elif args.command == 'collect':
        print(json.dumps(collect()))
    elif args.command == 'backup':
        config = read_json(args.config)
        with archive_lock(Path(config['root']), '.maintenance.lock'):
            print(json.dumps(backup(Path(config['root']), chrys_archive_root(config), config['peer'])))
    else:
        maintain(read_json(args.config), args.apply)


if __name__ == '__main__':
    main()
