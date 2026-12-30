#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from __future__ import annotations

import argparse
from collections import defaultdict, deque
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engineering.testing.scope.graph import source_graph  # noqa: E402
from engineering.testing.scope import rules as scope_rules  # noqa: E402

NON_BUSINESS_PREFIXES = (
    'docs/',
    '.github/',
    'engineering/docs/',
    'engineering/tests/',
    'engineering/testing/',
    'engineering/architecture/',
    'engineering/ci/',
    'engineering/development/',
    'business/tests/',
    'framework/tests/',
    'console/tests/',
    'operations/tests/',
    'observability/tests/',
)
NON_BUSINESS_FILES = {
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    '.gitignore',
    '.editorconfig',
    'eslint.config.mjs',
}
SHARED_SOURCE_PREFIXES = (
    'business/shared/',
    'framework/shared/',
    'observability/',
    'console/contracts/',
)


def is_non_business_path(path: str) -> bool:
    if path in NON_BUSINESS_FILES:
        return True
    if scope_rules.documentation(path):
        return True
    if path.startswith(NON_BUSINESS_PREFIXES):
        return True
    if '/docs/' in path or path.endswith('.md'):
        return True
    return False


def load_release_components(root: Path) -> dict:
    payload = json.loads((root / 'engineering/release/release-components.json').read_text(encoding='utf-8'))
    return payload['components']


def build_component_ownership(root: Path, components: dict, dependencies: dict):
    direct_owners: dict[str, set[str]] = defaultdict(set)
    all_nodes = set(dependencies.keys())
    for targets in dependencies.values():
        all_nodes.update(targets)

    def match_direct(path: str) -> set[str]:
        owners = set()
        for comp_id, spec in components.items():
            for bi in spec.get('buildInputs', []):
                if path == bi:
                    owners.add(comp_id)
            for sr in spec.get('sourceRoots', []):
                if sr.endswith('/'):
                    if path.startswith(sr):
                        owners.add(comp_id)
                elif path == sr:
                    owners.add(comp_id)
        return owners

    for node in all_nodes:
        owners = match_direct(node)
        if owners:
            direct_owners[node].update(owners)

    behavioral = getattr(dependencies, 'behavioral', dependencies)
    reverse: dict[str, set[str]] = defaultdict(set)
    for src, targets in behavioral.items():
        for dst in targets:
            reverse[dst].add(src)

    return match_direct, direct_owners, reverse


def resolve_changed_components(
    changed_files: list[str],
    match_direct,
    direct_owners: dict[str, set[str]],
    reverse: dict[str, set[str]],
) -> dict:
    comp_direct: dict[str, set[str]] = defaultdict(set)
    comp_propagated: dict[str, set[str]] = defaultdict(set)
    unmapped_source_files: list[str] = []

    for path in sorted(set(changed_files)):
        owners = set(match_direct(path)) | set(direct_owners.get(path, set()))
        if not owners and is_non_business_path(path):
            continue
        if owners:
            for comp_id in owners:
                comp_direct[comp_id].add(path)
        propagated_comps: set[str] = set()
        seen = {path}
        queue = deque([path])
        while queue:
            cur = queue.popleft()
            for dep in reverse.get(cur, ()):
                if dep in seen:
                    continue
                seen.add(dep)
                dep_owners = direct_owners.get(dep)
                if dep_owners:
                    propagated_comps.update(dep_owners)
                queue.append(dep)
        for comp_id in propagated_comps - owners:
            comp_propagated[comp_id].add(path)

        if not owners and not propagated_comps:
            if (
                path.startswith(SHARED_SOURCE_PREFIXES)
                or Path(path).suffix in scope_rules.SOURCE_SUFFIXES
                or path in {'package.json', 'package-lock.json', 'tsconfig.json'}
            ):
                unmapped_source_files.append(path)

    all_comp_ids = sorted(set(comp_direct.keys()) | set(comp_propagated.keys()))
    changed_components = [
        {
            'componentId': comp_id,
            'directFiles': sorted(comp_direct.get(comp_id, set())),
            'propagatedFiles': sorted(comp_propagated.get(comp_id, set())),
        }
        for comp_id in all_comp_ids
    ]
    non_business_only = (
        len(changed_components) == 0
        and len(unmapped_source_files) == 0
        and all(is_non_business_path(f) for f in changed_files)
    )
    return {
        'changedFiles': sorted(set(changed_files)),
        'changedComponents': changed_components,
        'unmappedSourceFiles': sorted(set(unmapped_source_files)),
        'nonBusinessOnly': non_business_only,
    }


def validate_git_ref(ref: str, label: str = 'git ref') -> str:
    if not isinstance(ref, str) or not ref:
        raise ValueError(f'Invalid {label}: must be a non-empty string')
    if ref.startswith('-') or any(ch.isspace() or ch == '\x00' for ch in ref):
        raise ValueError(f'Invalid {label}: {ref!r}')
    return ref


def git_diff_files(root: Path, base: str, head: str | None, committed: bool) -> list[str]:
    base = validate_git_ref(base, 'base ref')
    if head is not None:
        head = validate_git_ref(head, 'head ref')
        out = scope_rules.git(
            root,
            'diff',
            '--name-only',
            '--end-of-options',
            f'{base}...{head}' if committed else f'{base}..{head}',
            '--',
        )
        return [line.strip() for line in out.splitlines() if line.strip()]
    return sorted(scope_rules.changed_files(root, base, committed=committed))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Map changed files to release components via static dependency graph.')
    parser.add_argument('--root', default=str(ROOT), help='Repository root path')
    parser.add_argument('--base', help='Git base ref/commit')
    parser.add_argument('--head', help='Git head ref/commit (defaults to working tree unless --committed)')
    parser.add_argument('--committed', action='store_true', help='Compare committed base...head only')
    parser.add_argument('--files-json', help='JSON array of repository-relative changed file paths (skips git diff)')
    parser.add_argument('--ranges-json', help='JSON array of {"id": "...", "from": "<sha>", "to": "<sha>"} commit ranges to resolve in one graph pass')
    parser.add_argument('--no-graph', action='store_true', help='Skip dependency-cruiser graph and use direct sourceRoots/buildInputs only')
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    components = load_release_components(root)
    dependencies = {} if args.no_graph else source_graph(root)
    match_direct, direct_owners, reverse = build_component_ownership(root, components, dependencies)

    if args.ranges_json:
        ranges = json.loads(args.ranges_json)
        results = {}
        try:
            for item in ranges:
                rid = item['id']
                files = item.get('files')
                if files is None:
                    from_ref = validate_git_ref(item['from'], 'range from ref')
                    to_ref = validate_git_ref(item['to'], 'range to ref')
                    out = scope_rules.git(
                        root,
                        'diff',
                        '--name-only',
                        '--end-of-options',
                        f'{from_ref}..{to_ref}',
                        '--',
                    )
                    files = [line.strip() for line in out.splitlines() if line.strip()]
                results[rid] = resolve_changed_components(files, match_direct, direct_owners, reverse)
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        print(json.dumps({'ranges': results}, ensure_ascii=False, indent=2))
        return 0

    if args.files_json is not None:
        files = json.loads(args.files_json)
    elif args.base:
        try:
            files = git_diff_files(root, args.base, args.head, args.committed)
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
    else:
        raise SystemExit('Either --base, --files-json, or --ranges-json is required')

    result = resolve_changed_components(files, match_direct, direct_owners, reverse)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
