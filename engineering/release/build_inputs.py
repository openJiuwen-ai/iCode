#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import hashlib
import importlib.util
import json
import os
import re
import stat
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('test_scope', ROOT / 'engineering/testing/test_scope.py')
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)

COMMON = ['package.json', 'tsconfig.json', 'engineering/release/build/package.ts']
PLUGIN_MANIFEST_PATH = re.compile(r'^business/(?:domain|foundation)/[^/]+/manifest\.json$')

NON_BUILD_COMMANDS = {'dev', 'dev:watch', 'dev:plugin', 'server', 'service', 'daemon', 'core', 'ui', 'cli',
                      'control-cli', 'bootstrap:client', 'build:plugin-cli', 'test', 'test:focus', 'test:pr',
                      'test:fallback', 'test:system', 'test:jenkins:icode', 'test:deployment', 'test:coverage',
                      'typecheck', 'lint', 'lint:style', 'lint:ui', 'benchmark:observe', 'benchmark:client',
                      'check:test-contracts', 'check:business-e2e', 'check:business-e2e-v2', 'check:feature-catalog',
                      'check:user-guide', 'sync:user-guide'}
BUILD_ENTRIES = {'package': 'tsx engineering/release/build/package.ts',
                 'publish:release': 'tsx engineering/release/publish-release.ts'}
RELEASE_COMMANDS = set(BUILD_ENTRIES) | {'package:release'}
LIFECYCLE_COMMANDS = {'preinstall', 'install', 'postinstall', 'prepare', 'prepublish',
                      'prepublishOnly', 'prepackage', 'postpackage', 'prepublish:release', 'postpublish:release'}
TSCONFIG_NON_EMIT_FIELDS = {'include', 'exclude', 'files', 'references'}
TSCONFIG_ALLOWED_FIELDS = TSCONFIG_NON_EMIT_FIELDS | {'compilerOptions', 'extends'}


def package_rule_inputs(package):
    package = dict(package)
    for field in ('dependencies', 'devDependencies', 'optionalDependencies'):
        package.pop(field, None)
    scripts = package.get('scripts', {})
    if (not LIFECYCLE_COMMANDS.intersection(scripts)
            and all(scripts.get(key) == command for key, command in BUILD_ENTRIES.items())):
        package['scripts'] = {key: value for key, value in scripts.items() if key not in NON_BUILD_COMMANDS}
    return package


def tsconfig_rule_inputs(tsconfig):
    if not isinstance(tsconfig, dict):
        raise ValueError('invalid tsconfig.json declaration')
    unknown = set(tsconfig) - TSCONFIG_ALLOWED_FIELDS
    if unknown:
        raise ValueError(f'unsupported tsconfig.json top-level fields: {sorted(unknown)}')
    return {key: value for key, value in tsconfig.items() if key not in TSCONFIG_NON_EMIT_FIELDS}


class MissingBuildInput(ValueError):
    pass


SOURCE_IMPORT_SUFFIXES = {'.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'}
_BARE_IMPORT_CONTENT_CACHE = {}


def extract_bare_imports(source, paths):
    targets = sorted(path for path in set(paths) if Path(path).suffix in SOURCE_IMPORT_SUFFIXES)
    if not targets:
        return {}
    result = {}
    missing = []
    keys = {}
    for path in targets:
        digest = hashlib.sha256((source / path).read_bytes()).digest()
        key = (Path(path).suffix, digest)
        cached = _BARE_IMPORT_CONTENT_CACHE.get(key)
        if cached is not None:
            result[path] = cached
        else:
            missing.append(path)
            keys[path] = key
    if missing:
        raw = subprocess.check_output(
            ['node', str(ROOT / 'engineering/release/dispatcher-input.mjs'), '--bare-imports', str(source)],
            input=json.dumps(missing), text=True,
        )
        parsed = json.loads(raw)
        for path in missing:
            packages = frozenset(parsed.get(path, ()))
            _BARE_IMPORT_CONTENT_CACHE[keys[path]] = packages
            result[path] = packages
    return {path: set(packages) for path, packages in result.items()}


def package_inputs(source, paths, cache=None):
    manifest_key = ('__package_manifests__',)
    if cache is not None and manifest_key in cache:
        package, lock = cache[manifest_key]
    else:
        package = json.loads((source / 'package.json').read_text())
        lock = json.loads((source / 'package-lock.json').read_text())
        if lock.get('lockfileVersion') != 3 or not isinstance(lock.get('packages'), dict):
            raise ValueError('unsupported npm lockfile for release inputs')
        if cache is not None:
            cache[manifest_key] = (package, lock)
    packages = lock['packages']
    source_paths = [path for path in paths if Path(path).suffix in SOURCE_IMPORT_SUFFIXES]
    uncached = [path for path in source_paths if cache is None or ('__bare_imports__', path) not in cache]
    extracted = extract_bare_imports(source, uncached) if uncached else {}
    used = set()
    for path in source_paths:
        import_key = ('__bare_imports__', path)
        if cache is not None and import_key in cache:
            used.update(cache[import_key])
            continue
        found = extracted.get(path, set())
        if cache is not None:
            cache[import_key] = found
        used.update(found)
    declared = {**package.get('dependencies', {}), **package.get('devDependencies', {}),
                **package.get('optionalDependencies', {})}
    pending = [(name, '') for name in sorted(used)]
    selected = {}
    while pending:
        name, parent = pending.pop()
        candidates = []
        cursor = parent
        while True:
            candidates.append(f'{cursor + "/" if cursor else ""}node_modules/{name}')
            if not cursor:
                break
            cursor = cursor.rsplit('/node_modules/', 1)[0] if '/node_modules/' in cursor else ''
        path = next((entry for entry in candidates if entry in packages), None)
        if path is None:
            raise MissingBuildInput(f'missing locked build dependency: {name}')
        if path in selected:
            continue
        value = packages[path]
        selected[path] = value
        pending.extend((dependency, path) for dependency in {**value.get('dependencies', {}),
                       **value.get('optionalDependencies', {})})
    return {'declarations': {name: declared[name] for name in sorted(used) if name in declared},
            'transitiveImports': sorted(used - declared.keys()),
            'packages': dict(sorted(selected.items()))}


def ensure_source_commit(repo, commit, fetch_missing):
    kind = subprocess.run(['git', '-C', str(repo), 'cat-file', '-t', commit], capture_output=True, text=True)
    if (kind.returncode or kind.stdout.strip() != 'commit') and fetch_missing:
        fetched = subprocess.run(['git', '-C', str(repo), 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', commit], capture_output=True, text=True)
        if fetched.returncode:
            raise ValueError(f'build source commit fetch failed for {commit}: {fetched.stderr.strip()}')
        kind = subprocess.run(['git', '-C', str(repo), 'cat-file', '-t', commit], capture_output=True, text=True)
    if kind.returncode or kind.stdout.strip() != 'commit':
        raise ValueError(f'build source commit is unavailable: {commit}')


def archive(commit, directory):
    ensure_source_commit(ROOT, commit, os.environ.get('ICODE_FETCH_RELEASE_SOURCE') == '1')
    process = subprocess.Popen(['git', '-C', str(ROOT), 'archive', commit], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert process.stdout is not None
    with tarfile.open(fileobj=process.stdout, mode='r|') as source:
        source.extractall(directory, filter='data')
    error = process.communicate()[1]
    if process.returncode:
        raise RuntimeError(f'git archive failed: {error.decode().strip()}')


def component_seeds(source, component):
    inventory_file = source / 'engineering/release/release-components.json'
    try:
        inventory_text = inventory_file.read_text()
    except FileNotFoundError as error:
        raise MissingBuildInput('missing build input: engineering/release/release-components.json') from error
    inventory = json.loads(inventory_text)
    entries = {key: list(value['buildInputs']) for key, value in inventory['components'].items()}
    entries['bootstrap'] = ['engineering/release/assemble-bootstrap.ts',
                            'engineering/release/publish-bootstrap.sh',
                            'engineering/release/bootstrap-manifest.ts']
    derived_inputs = inventory.get('derivedBuildInputs')
    if derived_inputs is not None:
        if not isinstance(derived_inputs, dict):
            raise ValueError('invalid derivedBuildInputs declaration')
        for derived_id, paths in derived_inputs.items():
            if not isinstance(paths, list) or any(not isinstance(path, str) or not path for path in paths):
                raise ValueError(f'invalid derivedBuildInputs entry: {derived_id}')
            if derived_id in entries:
                entries[derived_id].extend(paths)
    if component not in entries:
        raise MissingBuildInput(f'unknown build component: {component}')
    seeds = entries[component] if component == 'server-runtime' else [*COMMON, *entries[component]]
    return seeds


def plugin_manifest_input(source, path, component):
    data = json.loads((source / path).read_text())
    if not isinstance(data, dict):
        raise ValueError(f'invalid plugin manifest declaration: {path}')
    if 'client' not in data and 'service' not in data:
        return None
    if not set(data) <= {'id', 'deployment', 'client', 'service'}:
        raise ValueError(f'invalid plugin manifest declaration: {path}')
    deployment = data.get('deployment')
    if deployment is not None and deployment not in {'core', 'optional'}:
        raise ValueError(f'invalid plugin manifest declaration: {path}')
    client = data.get('client')
    service = data.get('service')
    if client is not None and not isinstance(client, dict):
        raise ValueError(f'invalid plugin manifest declaration: {path}')
    if service is not None and not isinstance(service, dict):
        raise ValueError(f'invalid plugin manifest declaration: {path}')
    extra = {'deployment': deployment} if deployment is not None else {}
    if client is not None and client.get('id') == component:
        return {'id': data.get('id'), **extra, 'client': client}
    if service is not None and service.get('componentId') == component:
        return {'id': data.get('id'), **extra, 'service': service}
    if component == 'control-host':
        return None
    raise MissingBuildInput(f'missing plugin manifest section for {component}: {path}')


def license_inputs(paths, packages):
    if 'engineering/release/build/package-licenses.ts' not in paths:
        return set()
    files = {'LICENSE'}
    if 'framework/client/ui/src/contracts/ui-icons.ts' in paths:
        files.add('NOTICE')
    if 'engineering/release/build/pnpm-notices.ts' in paths:
        files.add('engineering/release/build/pnpm-licenses/NOTICE')
    if any(path in paths for path in ('engineering/release/build/client-process-runners.ts',
                                      'engineering/release/build/targets/client-core.ts')):
        files.add('engineering/release/build/licenses/Go.txt')
    supplemental = {
        'spdx-exceptions': 'CC-BY-3.0.txt',
        'spdx-license-ids': 'CC0-1.0.txt',
        'css-tree': 'CC0-1.0.txt',
        '@ant-design/icons-svg': 'ant-design-icons-svg.txt',
        '@npmcli/agent': 'ISC.txt',
        '@sigstore/verify': 'sigstore-verify.txt',
    }
    for path, package in packages.items():
        name = path.rsplit('node_modules/', 1)[-1]
        if name in supplemental:
            files.add('engineering/release/build/licenses/' + supplemental[name])
        if name == 'glob' and package['version'] == '14.0.6':
            files.add('engineering/release/build/licenses/glob-14.0.6.txt')
    return files


def identity(source, graph, component, file_hashes):
    seeds = component_seeds(source, component)
    runtime_graph = getattr(graph, 'behavioral', graph)
    visited, pending = set(), list(seeds)
    while pending:
        path = pending.pop()
        if path in visited:
            continue
        file = source / path
        try:
            mode = file.lstat().st_mode
        except FileNotFoundError as error:
            raise MissingBuildInput(f'missing build input: {path}') from error
        if not stat.S_ISREG(mode):
            raise ValueError(f'missing or linked build input: {path}')
        visited.add(path)
        if path != 'engineering/release/build/package.ts':
            pending.extend(runtime_graph.get(path, []))
    locked = package_inputs(source, visited, cache=file_hashes)
    for asset in license_inputs(visited, locked['packages']):
        if not (source / asset).is_file() or (source / asset).is_symlink():
            raise MissingBuildInput(f'missing or linked license input: {asset}')
        visited.add(asset)
    digest = hashlib.sha256()
    projected_digests = {}
    for path in sorted(visited):
        digest.update(path.encode() + b'\0')
        if path not in file_hashes:
            file = source / path
            file_hashes[path] = (file.stat().st_mode & 0o777, hashlib.sha256(file.read_bytes()).digest())
        mode, content = file_hashes[path]
        if path == 'package.json':
            package = json.loads((source / path).read_text())
            content = hashlib.sha256(json.dumps(package_rule_inputs(package), sort_keys=True).encode()).digest()
            projected_digests[path] = content.hex()
        elif path == 'tsconfig.json':
            tsconfig = json.loads((source / path).read_text())
            content = hashlib.sha256(json.dumps(tsconfig_rule_inputs(tsconfig), sort_keys=True).encode()).digest()
            projected_digests[path] = content.hex()
        elif path == 'engineering/release/build/plugin-targets.json':
            targets = json.loads((source / path).read_text())
            if (not isinstance(targets, dict) or targets.get('schemaVersion') != 1
                    or not isinstance(targets.get('plugins'), dict)
                    or set(targets) != {'schemaVersion', 'plugins'}):
                raise ValueError('invalid plugin build targets declaration')
            if component not in targets['plugins']:
                raise MissingBuildInput(f'missing plugin build target: {component}')
            content = hashlib.sha256(json.dumps({
                'schemaVersion': targets['schemaVersion'],
                'target': targets['plugins'][component],
            }, sort_keys=True).encode()).digest()
            projected_digests[path] = content.hex()
        elif PLUGIN_MANIFEST_PATH.fullmatch(path):
            section = plugin_manifest_input(source, path, component)
            if section is not None:
                content = hashlib.sha256(json.dumps(section, sort_keys=True).encode()).digest()
                projected_digests[path] = content.hex()
        elif path == 'engineering/release/versions.json':
            readers = tuple(sorted(name for name in visited if Path(name).suffix in scope.SOURCE_SUFFIXES
                and name != 'engineering/release/build/package.ts' and 'versions.json' in (source / name).read_text()))
            key = ('version-keys', readers)
            if key not in file_hashes:
                file_hashes[key] = json.loads(subprocess.check_output([
                    'node', str(ROOT / 'engineering/release/dispatcher-input.mjs'), '--version-keys', str(source), json.dumps(readers)], text=True))
            references = file_hashes[key]
            if references is not None:
                declarations = json.loads((source / path).read_text())
                selected = {}
                for reference in references:
                    if reference not in declarations['components']:
                        raise MissingBuildInput(f'missing build version input: {reference}')
                    selected[reference] = declarations['components'][reference]
                content = hashlib.sha256(json.dumps({'schemaVersion': declarations['schemaVersion'], 'components': selected}, sort_keys=True).encode()).digest()
                projected_digests[path] = content.hex()
        digest.update(str(mode).encode() + b'\0')
        digest.update(content)
    lock_bytes = json.dumps(locked, sort_keys=True).encode()
    projected_digests['package-lock.json'] = hashlib.sha256(lock_bytes).hexdigest()
    if component == 'server-runtime':
        digest.update(b'runtime-package-lock-closure\0')
        digest.update(lock_bytes)
        return {'sha256': digest.hexdigest(), 'files': sorted(visited | {'package.json', 'package-lock.json'}),
                'projectedDigests': dict(sorted(projected_digests.items()))}
    digest.update(b'package-lock-closure\0')
    digest.update(lock_bytes)
    return {'sha256': digest.hexdigest(), 'files': sorted(visited | {'package-lock.json', 'engineering/release/release-components.json'}),
            'projectedDigests': dict(sorted(projected_digests.items()))}


def resolve_commit(revision):
    return subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--verify', f'{revision}^{{commit}}'], text=True).strip()


def analyze_commit(commit, requested_components, all_components=False, allow_missing_inputs=False):
    with tempfile.TemporaryDirectory(prefix='icode-release-inputs-') as temporary:
        source = Path(temporary)
        start = time.monotonic()
        archive(commit, source)
        (source / 'node_modules').symlink_to(ROOT / 'node_modules', target_is_directory=True)
        archived = time.monotonic()
        result = {}
        file_hashes = {}
        requested = list(dict.fromkeys(requested_components))
        components = list(requested)
        if all_components:
            try:
                inventory_text = (source / 'engineering/release/release-components.json').read_text()
            except FileNotFoundError as error:
                if not allow_missing_inputs:
                    raise MissingBuildInput('missing build input: engineering/release/release-components.json') from error
            else:
                inventory = json.loads(inventory_text)
                components = sorted(set(components) | set(inventory['components']) | {'bootstrap'})
        seeds = set()
        for component in components:
            try:
                seeds.update(component_seeds(source, component))
            except MissingBuildInput:
                if component in requested and not allow_missing_inputs:
                    raise
        roots = sorted(path for path in seeds if Path(path).suffix in scope.SOURCE_SUFFIXES
                       and path != 'engineering/release/build/package.ts')
        dependencies = scope.source_graph(ROOT, source, entry_points=roots)
        graphed = time.monotonic()
        runtime_graph = getattr(dependencies, 'behavioral', dependencies)
        candidate_sources = {path for path in seeds if (source / path).is_file()}
        for src_path, targets in runtime_graph.items():
            if (source / src_path).is_file():
                candidate_sources.add(src_path)
            for target in targets:
                if (source / target).is_file():
                    candidate_sources.add(target)
        for path, packages in extract_bare_imports(source, candidate_sources).items():
            file_hashes[('__bare_imports__', path)] = packages
        for component in components:
            try:
                result[component] = identity(source, dependencies, component, file_hashes)
            except MissingBuildInput:
                if component in requested and not allow_missing_inputs:
                    raise
                result[component] = None
        if os.environ.get('ICODE_RELEASE_INPUT_METRICS') == '1':
            print(json.dumps({'commit': commit, 'components': len(components), 'hashedFiles': len(file_hashes),
                              'archiveMs': round((archived - start) * 1000), 'graphMs': round((graphed - archived) * 1000),
                              'hashMs': round((time.monotonic() - graphed) * 1000)}), file=sys.stderr)
        return result


def diff_commits(base_commit, head_commit, requested_components, all_components=False, allow_missing_inputs=False):
    base_inputs = analyze_commit(base_commit, requested_components, all_components=all_components, allow_missing_inputs=allow_missing_inputs)
    head_inputs = analyze_commit(head_commit, requested_components, all_components=all_components, allow_missing_inputs=allow_missing_inputs)
    diff_files = [path for path in subprocess.check_output(
        ['git', '-C', str(ROOT), 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base_commit, head_commit, '--'],
        text=True,
    ).split('\0') if path]
    changed = {}
    causes = {}
    added = sorted(c for c in head_inputs if c not in base_inputs and head_inputs[c] is not None)
    removed = sorted(c for c in base_inputs if c not in head_inputs and base_inputs[c] is not None)
    for component in sorted(set(base_inputs) & set(head_inputs)):
        prev_item, cur_item = base_inputs[component], head_inputs[component]
        if prev_item is None or cur_item is None:
            if prev_item != cur_item:
                changed[component] = []
            continue
        if prev_item['sha256'] == cur_item['sha256']:
            continue
        union_files = set(prev_item['files']) | set(cur_item['files'])
        same_files = prev_item['files'] == cur_item['files']
        prev_proj = prev_item.get('projectedDigests', {})
        cur_proj = cur_item.get('projectedDigests', {})
        component_causes = []
        for path in sorted(path for path in diff_files if path in union_files):
            if path == 'engineering/release/release-components.json' and same_files:
                continue
            if path in prev_proj and path in cur_proj and prev_proj[path] == cur_proj[path]:
                continue
            component_causes.append(path)
            causes[path] = causes.get(path, 0) + 1
        changed[component] = component_causes
    ranked_causes = dict(sorted(causes.items(), key=lambda item: (-item[1], item[0])))
    return {
        'base': base_commit,
        'commit': head_commit,
        'changedCount': len(changed),
        'changedComponents': sorted(changed),
        'addedComponents': added,
        'removedComponents': removed,
        'causes': ranked_causes,
        'components': changed,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--commit', required=True)
    parser.add_argument('--component', action='append', default=[])
    parser.add_argument('--allow-missing-inputs', action='store_true')
    parser.add_argument('--all-components', action='store_true', help='Warm all registered identities from this same source graph')
    parser.add_argument('--diff-base', help='Compare build inputs against a base commit/ref and report exact blast radius and triggering files')
    parser.add_argument('--max-components', type=int, help='With --diff-base, fail with exit code 2 if changed component count exceeds this limit')
    args = parser.parse_args()
    if not args.component and not args.all_components:
        parser.error('at least one --component or --all-components is required')
    if args.diff_base:
        base_commit = resolve_commit(args.diff_base)
        head_commit = resolve_commit(args.commit)
        report = diff_commits(base_commit, head_commit, args.component,
                              all_components=args.all_components, allow_missing_inputs=args.allow_missing_inputs)
        print(json.dumps(report, sort_keys=True, indent=2))
        if args.max_components is not None and report['changedCount'] > args.max_components:
            sys.exit(2)
        return
    if len(args.commit) != 40 or any(char not in '0123456789abcdef' for char in args.commit):
        parser.error('a pinned 40-digit commit is required')
    result = analyze_commit(args.commit, args.component,
                            all_components=args.all_components, allow_missing_inputs=args.allow_missing_inputs)
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
