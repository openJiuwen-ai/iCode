# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from collections import defaultdict
from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile

from build_inputs import archive


NPM = 'npm.cmd' if os.name == 'nt' else 'npm'
INSTALL = [NPM, 'ci', '--include=dev', '--prefer-offline', '--no-audit', '--no-fund']
MAX_INSTALLS = 4


def install_key(source):
    package = (source / 'package.json').read_bytes()
    lock = (source / 'package-lock.json').read_bytes()
    manifest = json.loads(package)
    locked = json.loads(lock)
    lifecycle = {'preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'}
    if (locked.get('lockfileVersion') != 3 or manifest.get('workspaces')
            or lifecycle.intersection(manifest.get('scripts', {}))
            or (source / 'npm-shrinkwrap.json').exists() or os.environ.get('ESBUILD_BINARY_PATH')
            or any(path and (entry.get('link') or not entry.get('integrity')
                             or entry.get('resolved', '').startswith('file:'))
                   for path, entry in locked['packages'].items())):
        return None
    runtime = subprocess.check_output(['node', '-p', 'JSON.stringify([process.platform,process.arch,process.versions])'], cwd=source)
    config = json.loads(subprocess.check_output([NPM, 'config', 'list', '--long', '--json'], cwd=source))
    npm_version = subprocess.check_output([NPM, '--version'], cwd=source)
    settings = json.dumps([INSTALL, platform.libc_ver(), os.environ.get('NODE_ENV'), config], sort_keys=True).encode()
    return hashlib.sha256(b'\0'.join([b'v1', package, lock, runtime, npm_version, settings])).hexdigest()


def installation_digest(directory, key):
    if not stat.S_ISDIR(directory.lstat().st_mode):
        raise ValueError(f'invalid dependency directory: {directory}')
    digest = hashlib.sha256(key.encode('ascii'))

    def visit(root):
        for entry in sorted(os.scandir(root), key=lambda item: item.name):
            mode = entry.stat(follow_symlinks=False).st_mode
            digest.update(os.fsencode(entry.name) + b'\0' + str(mode).encode() + b'\0')
            if stat.S_ISDIR(mode):
                visit(entry.path)
                digest.update(b'\0')
            elif stat.S_ISLNK(mode):
                digest.update(os.fsencode(os.readlink(entry.path)) + b'\0')
            elif stat.S_ISREG(mode):
                with open(entry.path, 'rb') as stream:
                    digest.update(hashlib.file_digest(stream, 'sha256').digest())
            else:
                raise ValueError(f'unsupported dependency file: {entry.path}')

    visit(directory)
    return digest.hexdigest()


@contextmanager
def installed_dependencies(source, cache):
    key = install_key(source)
    if key is None:
        subprocess.run(INSTALL, cwd=source, stdout=sys.stderr, check=True)
        yield
        return

    entry = cache / key
    private = source.parent / 'install'
    modules = source / 'node_modules'
    try:
        entry.rename(private)
    except FileNotFoundError:
        subprocess.run(INSTALL, cwd=source, stdout=sys.stderr, check=True)
        expected = installation_digest(modules, key)
        private.mkdir()
        with (private / 'digest').open('x', encoding='ascii') as stamp:
            stamp.write(expected)
            stamp.flush()
            os.fsync(stamp.fileno())
    else:
        if not stat.S_ISDIR(private.lstat().st_mode):
            raise ValueError(f'invalid plugin dependency cache entry: {key}')
        expected = (private / 'digest').read_text(encoding='ascii')
        (private / 'node_modules').rename(modules)
        if installation_digest(modules, key) != expected:
            raise ValueError(f'corrupt cached plugin dependencies: {key}')
    yield
    if installation_digest(modules, key) != expected:
        raise ValueError('plugin build modified installed dependencies')
    modules.rename(private / 'node_modules')
    try:
        private.rename(entry)
    except OSError as error:
        if error.errno not in (errno.EEXIST, errno.ENOTEMPTY):
            raise
        shutil.rmtree(private)


def prune_installs(cache, scratch):
    entries = []
    for path in cache.iterdir():
        if re.fullmatch(r'[0-9a-f]{64}', path.name):
            try:
                entries.append((path.lstat().st_mtime_ns, path))
            except FileNotFoundError:
                continue
    for _, path in sorted(entries, reverse=True)[MAX_INSTALLS:]:
        try:
            path.rename(scratch / path.name)
        except FileNotFoundError:
            continue


def output_files(dist, targets):
    files = {}
    owners = defaultdict(list)
    extras = []
    for path in dist.rglob('*'):
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            continue
        if not stat.S_ISREG(mode):
            raise ValueError(f'unsupported plugin output: {path}')
        with path.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        relative = path.relative_to(dist).as_posix()
        proof = (stat.S_IMODE(mode), digest)
        if path.name in {'artifact.json', 'server-artifact.json'}:
            packed = json.loads(path.read_bytes())
            manifest = packed.get('manifest', packed)
            identity = manifest['id'] if 'manifest' in packed else manifest['componentId']
            if identity not in targets or identity in files or manifest['version'] != targets[identity]:
                raise ValueError(f'unexpected packaged identity for {identity}@{manifest["version"]}')
            files[identity] = {relative: proof}
            owners[path.parent].append(identity)
        else:
            extras.append((path, relative, proof))
    for component, version in targets.items():
        if component not in files:
            raise ValueError(f'build did not produce {component}@{version}')
    for path, relative, proof in extras:
        matches = [owner for parent in path.parents if parent in owners for owner in owners[parent]]
        if len(matches) != 1:
            raise ValueError(f'plugin output requires a unique owner: {relative}')
        files[matches[0]][relative] = proof
    return files


def compare(source_commit, components):
    by_commit = defaultdict(dict)
    for item in components:
        component = item['componentId']
        for commit in dict.fromkeys((source_commit, item['baselineCommit'])):
            if not re.fullmatch(r'[0-9a-f]{40}', commit):
                raise ValueError(f'invalid pinned source: {commit}')
            if component in by_commit[commit]:
                raise ValueError(f'duplicate plugin target: {component}')
            by_commit[commit][component] = item['version']

    snapshots = {}
    cache_home = os.environ.get('LOCALAPPDATA' if os.name == 'nt' else 'XDG_CACHE_HOME') or Path.home() / '.cache'
    cache = Path(cache_home).resolve() / 'icode-teams' / 'plugin-dependencies'
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='teams-plugin-output-', dir=cache) as temp:
        source = Path(temp) / 'source'
        plan_file = Path(temp) / 'plan.json'
        build_env = {'ICODE_LARK_CLI_TOOLS_CACHE': str(Path(temp) / 'lark-cli-tools'),
                     **os.environ, 'ICODE_RELEASE_PLAN_FILE': str(plan_file)}
        for commit, targets in by_commit.items():
            source.mkdir()
            archive(commit, source)
            delivery = json.loads((source / 'engineering/release/versions.json').read_bytes())['deliveryVersion']
            planned = [{'componentId': component, 'version': version} for component, version in targets.items()]
            plan_file.write_text(json.dumps({'deliveryVersion': delivery, 'new': planned, 'reuse': []}), encoding='utf-8')
            with installed_dependencies(source, cache):
                subprocess.run(['node', '--import', 'tsx', 'engineering/release/build/package.ts', '--quiet'],
                               cwd=source, stdout=sys.stderr, check=True, env=build_env)
                snapshots[commit] = output_files(source / 'dist', targets)
            shutil.rmtree(source)
        prune_installs(cache, Path(temp))
    return {item['componentId']: snapshots[source_commit][item['componentId']] ==
            snapshots[item['baselineCommit']][item['componentId']] for item in components}


if __name__ == '__main__':
    plan = json.load(sys.stdin)
    print(json.dumps(compare(plan['sourceCommit'], plan['components'])))
