# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import json
import os
import shutil
import subprocess
import tarfile
import tempfile
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .rules import (GRAPH_INPUTS, SOURCE_SUFFIXES, git, matches,
                    read_control_scopes, registered_platform_scopes)


def link_dependencies(link, target):
    target = target.resolve(strict=True)
    if os.name == 'nt':
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        script = ('New-Item -ItemType Junction -Path ' + quote(link)
                  + ' -Value ' + quote(target) + ' -ErrorAction Stop | Out-Null')
        subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                       check=True, capture_output=True, text=True, encoding='utf-8')
    else:
        link.symlink_to(target, target_is_directory=True)


def unlink_dependencies(link):
    if os.name == 'nt':
        if not link.is_junction():
            raise RuntimeError('Expected dependency junction: ' + str(link))
        link.rmdir()
    else:
        link.unlink()


def dynamic_paths(rule, dependencies, *, behavioral=False):
    if not rule.get('follow_imports'):
        return {}
    dependencies = getattr(dependencies, 'behavioral', dependencies) if behavioral else dependencies
    entries = rule['follow_imports'] if isinstance(rule['follow_imports'], list) else rule['inputs']
    found = {}
    pending = deque((path, [path]) for path in sorted(dependencies) if matches(path, entries))
    while pending:
        path, chain = pending.popleft()
        if path not in found:
            found[path] = chain
            pending.extend((target, [target, *chain]) for target in dependencies.get(path, []))
    return found


def dynamic_dependencies(rule, dependencies):
    return set(dynamic_paths(rule, dependencies))


class DependencyGraph(dict):
    def __init__(self, dependencies, scopes, behavioral=None, type_only=()):
        super().__init__(dependencies)
        self.scopes = scopes
        self.behavioral = behavioral if behavioral is not None else dependencies
        self.type_only = set(type_only)


def scoped_dependencies(dependencies, test):
    scopes = getattr(dependencies, 'scopes', None)
    if not scopes or test not in scopes['tests']:
        return dependencies
    excluded = set(scopes['tests'][test]['excludes'])
    composition = scopes['composition']
    return {**dependencies, composition: [target for target in dependencies.get(composition, [])
            if scopes['modules'].get(target) not in excluded]}


def reverse_paths(dependencies, seeds):
    reverse = defaultdict(set)
    for source, targets in dependencies.items():
        for target in targets:
            reverse[target].add(source)
    found = {}
    queue = deque((seed, [seed]) for seed in seeds)
    seen = set(seeds)
    while queue:
        path, chain = queue.popleft()
        if path.endswith('.test.ts'):
            found.setdefault(path, chain)
        for dependent in sorted(reverse[path]):
            if dependent not in seen:
                seen.add(dependent)
                queue.append((dependent, chain + [dependent]))
    return found


def affected_test_paths(dependencies, seeds):
    behavioral = getattr(dependencies, 'behavioral', dependencies)
    candidates = reverse_paths(behavioral, seeds)
    scopes = getattr(dependencies, 'scopes', None)
    if not scopes:
        return candidates
    result = {}
    for test, chain in candidates.items():
        if test not in scopes['tests']:
            result[test] = chain
        else:
            scoped = reverse_paths(scoped_dependencies(DependencyGraph(behavioral, scopes), test), seeds)
            if test in scoped:
                result[test] = scoped[test]
    return result


def artifact_test_platforms(dependencies):
    platforms = defaultdict(set)
    for owner, declared in getattr(dependencies, 'artifact_inputs', {}).items():
        for test in affected_test_paths(dependencies, [owner]):
            platforms[test].update(declared)
    return dict(platforms)


def execution_platform_scopes(root, dependencies):
    scopes = registered_platform_scopes(root)
    for test, platforms in artifact_test_platforms(dependencies).items():
        scopes[test] = scopes.get(test, platforms) & platforms
        if not scopes[test]:
            raise ValueError('Artifact fixture and test platform scopes conflict: ' + test)
    return scopes


def source_graph(root, source_root=None, entry_points=None):
    source_root = source_root or root
    inputs = [name for name in (GRAPH_INPUTS if entry_points is None else entry_points) if (source_root / name).exists()]
    if not inputs:
        return {}
    binary = root / 'node_modules/.bin/depcruise'
    if os.name == 'nt':
        windows_binary = binary.with_name('depcruise.cmd')
        if windows_binary.exists():
            binary = windows_binary
    if not binary.exists():
        raise RuntimeError('dependency-cruiser is required; run npm ci first')
    dependencies, behavioral = {}, {}
    pending, analyzed = inputs, set()
    while pending:
        analyzed.update(pending)
        result = subprocess.run(
            [str(binary), *pending, '--config', str(source_root / '.dependency-cruiser.cjs'),
             '--output-type', 'json', '--progress', 'none'],
            cwd=source_root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
        if result.returncode:
            raise RuntimeError('dependency-cruiser failed:\n' + result.stderr.strip())
        payload = json.loads(result.stdout)
        for module in payload['modules']:
            dependencies[module['source']] = [dep['resolved'] for dep in module['dependencies'] if dep.get('resolved')]
            behavioral[module['source']] = [dep['resolved'] for dep in module['dependencies']
                                            if dep.get('resolved')
                                            and not ({'type-only', 'type-import'} & set(dep.get('dependencyTypes', [])))]
        packs = source_pack_graph(source_root, None if entry_points is None else list(dependencies))
        pending = sorted({path for paths in packs.values() for path in paths
                          if path not in dependencies and path not in analyzed and Path(path).suffix in SOURCE_SUFFIXES}) if entry_points is not None else []
        for source, assets in packs.items():
            dependencies[source] = sorted(set(dependencies.get(source, [])) | set(assets))
            behavioral[source] = sorted(set(behavioral.get(source, [])) | set(assets))
    return DependencyGraph(dependencies, read_control_scopes(source_root), behavioral)


def source_pack_graph(source_root, sources=None):
    pack_script = source_root / 'engineering/architecture/pack-dependencies.mjs'
    if not pack_script.is_file():
        pack_script = source_root / 'tools/checks/pack-dependencies.mjs'
    if not pack_script.is_file():
        raise RuntimeError('pack dependency analyzer is missing from the inspected revision')
    return json.loads(subprocess.check_output(
        ['node', str(pack_script), str(source_root), *([] if sources is None else [json.dumps(sources)])], text=True, encoding='utf-8'))


def graph(root, source_root=None):
    if source_root is None and (root / '.git').exists():
        files = git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0')
        with tempfile.TemporaryDirectory(prefix='icode-candidate-scope-') as directory:
            snapshot = Path(directory)
            for file in set(files) - {''}:
                if file == 'node_modules':
                    continue
                original = root / file
                if original.is_file() or original.is_symlink():
                    destination = snapshot / file
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(original, destination, follow_symlinks=False)
            link = snapshot / 'node_modules'
            link_dependencies(link, root / 'node_modules')
            try:
                return _graph(root, snapshot)
            finally:
                unlink_dependencies(link)
    return _graph(root, source_root)


def _graph(root, source_root=None):
    source_root = source_root or root
    dependencies = source_graph(root, source_root)
    if not dependencies:
        return dependencies
    from engineering.testing.runtime_inputs import runtime_edges, artifact_inputs
    dep_list = list(dependencies)
    with ThreadPoolExecutor(max_workers=2) as workers:
        edges_future = workers.submit(runtime_edges, root, source_root, dep_list)
        types_future = workers.submit(
            subprocess.run,
            ['node', str(root / 'engineering/architecture/type-inputs.mjs'), str(source_root)],
            input=json.dumps(dep_list), text=True, encoding='utf-8', capture_output=True, check=True,
        )
        edges = edges_future.result()
        type_inputs = types_future.result()
    for owner, targets in edges.items():
        for view in (dependencies, dependencies.behavioral):
            view[owner] = sorted(set(view.get(owner, [])) | set(targets))
    result = DependencyGraph(dependencies, dependencies.scopes, dependencies.behavioral, json.loads(type_inputs.stdout))
    result.artifact_inputs = artifact_inputs(source_root, dependencies)
    return result


def base_graph(root, base):
    merge_base = git(root, 'merge-base', base, 'HEAD').strip()
    with tempfile.TemporaryDirectory(prefix='icode-test-scope-') as directory:
        snapshot = Path(directory)
        archive = subprocess.Popen(['git', '-C', str(root), 'archive', merge_base],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=dict(os.environ))
        assert archive.stdout is not None
        with tarfile.open(fileobj=archive.stdout, mode='r|') as tar:
            tar.extractall(snapshot, filter='data')
        stderr = archive.communicate()[1]
        if archive.returncode:
            raise subprocess.CalledProcessError(archive.returncode, archive.args, stderr=stderr)
        link = snapshot / 'node_modules'
        link_dependencies(link, root / 'node_modules')
        try:
            return graph(root, snapshot)
        finally:
            unlink_dependencies(link)
