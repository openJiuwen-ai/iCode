# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import json
import os
import re
import shlex
from collections import defaultdict
from pathlib import Path

from .graph import (affected_test_paths, base_graph, dynamic_paths,
                    execution_platform_scopes, graph, reverse_paths)
from .rules import (APPLICATION_VERSION_FIELDS, BOUNDARY_PATTERNS, CONTROL_SCOPES,
                    DOCS_CHECK, DYNAMIC_RULES, EXECUTABLE_SUFFIXES,
                    INTEGRATION_SMOKE_TESTS, LEGACY_PLUGIN_TESTS,
                    MANUAL_TESTS, PLATFORM_TESTS, RUNNER, SCAN_TESTS, SOURCE_SUFFIXES,
                    VERSIONS_PATH, WINDOWS_INSTALL_TESTS, changed_dependencies,
                    changed_package_scripts, documentation, git, matches,
                    parse_version_declarations, pr_delivery_category,
                    read_migration_paths, root_configuration, test_platform)


def is_version_refresh(root, baseline, committed):
    before_entry = git(root, 'ls-tree', baseline, '--', VERSIONS_PATH).split()
    after_entry = git(root, 'ls-tree', 'HEAD', '--', VERSIONS_PATH).split()
    path = root / VERSIONS_PATH
    if (not before_entry or before_entry[0] != '100644'
            or not after_entry or after_entry[0] != '100644'
            or not committed and (path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o111)):
        return False
    if not committed:
        staged_entry = git(root, 'ls-files', '--stage', '--', VERSIONS_PATH).split()
        if len(staged_entry) != 4 or staged_entry[0] != '100644' or staged_entry[2] != '0':
            return False
    before = parse_version_declarations(git(root, 'show', baseline + ':' + VERSIONS_PATH))
    after = parse_version_declarations(git(root, 'show', 'HEAD:' + VERSIONS_PATH) if committed else path.read_text(encoding='utf-8'))
    declarations = [before, after]
    if not committed:
        declarations += [parse_version_declarations(git(root, 'show', revision + ':' + VERSIONS_PATH))
                         for revision in ('HEAD', '')]
    version_fields = {'deliveryVersion', *APPLICATION_VERSION_FIELDS}
    fields = {'schemaVersion', 'components'} | version_fields
    if not isinstance(before, dict) or set(before) != fields:
        return False
    if any(not isinstance(value, dict) or not fields <= value.keys() for value in declarations[1:]):
        raise ValueError('Missing required version declaration fields')
    if any(set(value) != fields
           or type(value['schemaVersion']) is not int or value['schemaVersion'] != 1
           or not isinstance(value['components'], dict) or not value['components']
           or value['components'].keys() != before['components'].keys()
           for value in declarations):
        return False
    stable = re.compile(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)')
    def versions(value):
        return {**{field: value[field] for field in version_fields},
                **{'components.' + key: version for key, version in value['components'].items()}}
    baseline_versions = versions(before)
    for value in declarations:
        for name, version in versions(value).items():
            if not isinstance(version, str) or not stable.fullmatch(version):
                raise ValueError('Invalid stable version: ' + name)
            if tuple(map(int, version.split('.'))) < tuple(map(int, baseline_versions[name].split('.'))):
                raise ValueError('Version must not decrease: ' + name)
    return any(value != before for value in declarations[1:])


def check_mixed_application_versions(root, baseline, committed):
    revisions = (baseline, 'HEAD') if committed else (baseline, 'HEAD', '')
    before, *candidates = [parse_version_declarations(git(root, 'show', f'{revision}:{VERSIONS_PATH}'))
                           for revision in revisions]
    if not committed:
        path = root / VERSIONS_PATH
        if path.is_symlink() or not path.is_file():
            raise ValueError('Expected a regular version declaration file: ' + VERSIONS_PATH)
        candidates.append(parse_version_declarations(path.read_text(encoding='utf-8')))
    if any(not isinstance(value, dict) for value in (before, *candidates)):
        raise ValueError('Expected a version declaration object: ' + VERSIONS_PATH)
    missing = object()
    changed = [field for field in APPLICATION_VERSION_FIELDS
               if any(value.get(field, missing) != before.get(field, missing) for value in candidates)]
    if changed:
        raise ValueError(f"Application version changes ({', '.join(changed)}) require a dedicated PR "
                         f'containing only version increments in {VERSIONS_PATH}. Move other changes to a separate PR.')


def classify_changes(root, files, base, committed=True, *, require_standalone_application_versions=False):
    if all(documentation(path) for path in files):
        return 'docs'
    versions_only = set(files) == {VERSIONS_PATH}
    if versions_only or (require_standalone_application_versions and VERSIONS_PATH in files):
        baseline = git(root, 'merge-base', base, 'HEAD').strip()
        if versions_only and is_version_refresh(root, baseline, committed):
            return 'versions'
        if require_standalone_application_versions:
            check_mixed_application_versions(root, baseline, committed)
    return 'code'


def add_reason(reasons, test, kind, changed, detail, path=None, revision=None):
    reason = {'kind': kind, 'changed': changed, 'detail': detail}
    if path:
        reason['path'] = path
    if revision:
        reason['revision'] = revision
    if reason not in reasons[test]:
        reasons[test].append(reason)


def validate_plugins(root, dependencies):
    for manifest_path in [*root.glob('business/foundation/*/manifest.json'),
                          *root.glob('business/domain/*/manifest.json')]:
        relative = manifest_path.relative_to(root).as_posix()
        source = json.loads(manifest_path.read_text())
        plugin_root = manifest_path.parent
        if source.get('id') != plugin_root.name:
            raise ValueError(f'Plugin manifest id does not match its directory: {relative}')
        if set(source) - {'id', 'deployment', 'client', 'service'} or not any(role in source for role in ('client', 'service')):
            raise ValueError(f'Plugin must declare client or service: {relative}')
        if 'deployment' in source and source['deployment'] not in {'core', 'optional'}:
            raise ValueError(f'Plugin has invalid deployment declaration: {relative}')
        for role in ('client', 'service'):
            if role not in source:
                continue
            manifest = source[role]
            identity = 'id' if role == 'client' else 'componentId'
            required = (identity, 'hostApi', 'business' if role == 'client' else 'entry', 'contract')
            if not isinstance(manifest, dict) or any(not isinstance(manifest.get(key), str) or not manifest[key] for key in required):
                raise ValueError(f'Plugin has invalid {role} declaration: {relative}')
            if 'ui' in manifest and (not isinstance(manifest['ui'], str) or not isinstance(manifest.get('uiApi'), str)):
                raise ValueError(f'Plugin has invalid UI declaration: {relative}')
            if not (plugin_root / 'src' / role).is_dir():
                raise ValueError(f'Plugin has no {role} source directory: {relative}')
        nested = []
        for current, dirs, filenames in os.walk(plugin_root):
            dirs[:] = [name for name in dirs if name not in ('node_modules', 'coverage', 'dist')]
            if 'manifest.json' in filenames:
                candidate = Path(current) / 'manifest.json'
                if candidate != manifest_path:
                    nested.append(candidate)
        if nested:
            raise ValueError(f'Independent plugin must not be nested: {nested[0]}')
        pack = plugin_root / 'pack.ts'
        if not pack.exists():
            raise ValueError(f'Plugin has no pack.ts: {relative}')
        related = reverse_paths(dependencies, [pack.relative_to(root).as_posix(), relative])
        if not related:
            raise ValueError(f'Plugin has no statically or explicitly related test: {relative}')


def plugin_tests(root, dependencies, pack=None):
    if pack:
        side = 'service' if pack == 'server-pack.ts' else 'client'
        seeds = [path for path in dependencies if path.startswith(('business/foundation/', 'business/domain/'))
                 and (path.endswith('/src/' + pack) or path.endswith(f'/src/{side}/pack.ts')
                      or path.count('/') == 3 and path.endswith('/pack.ts'))]
    else:
        seeds = [path.relative_to(root).as_posix()
                 for pattern in ('business/foundation/*/pack.ts', 'business/foundation/*/manifest.json',
                                 'business/domain/*/pack.ts', 'business/domain/*/manifest.json')
                 for path in root.glob(pattern)]
        seeds = sorted(set(seeds) | {path for path in dependencies
            if path.startswith(('business/foundation/', 'business/domain/'))
            and (path.count('/') == 3 and path.endswith(('/pack.ts', '/manifest.json'))
                 or path.count('/') == 4 and path.endswith(('/src/pack.ts', '/src/manifest.json')))})
    return sorted(reverse_paths(dependencies, seeds))


def precise_plan(root, files, base, dependencies=None, old_dependencies=None):
    diff_check = shlex.join(['git', 'diff', '--check', f'{base}...HEAD'])
    code = [path for path in files if not documentation(path)]
    if not code:
        return dict(scope='docs' if files else 'empty', files=files,
                    tests={p: [] for p in ('linux', 'windows', 'macos')},
                    checks=[diff_check] + ([DOCS_CHECK] if files else []), reasons={}, unclassified=[],
                    configuration={'globalInputs': [], 'scripts': [], 'kind': 'none'}, typeInputs=[])
    dependencies = dependencies if dependencies is not None else graph(root)
    old_dependencies = old_dependencies if old_dependencies is not None else base_graph(root, base)
    migration = read_migration_paths(root)
    reasons = defaultdict(list)
    placements = defaultdict(set)
    covered = set()
    behavioral = set()
    type_inputs = set()
    configuration = root_configuration(root, base, files)
    runtime_rules = [(rule, dynamic_paths(rule, dependencies, behavioral=True),
                     dynamic_paths(rule, old_dependencies, behavioral=True)) for rule in DYNAMIC_RULES]
    checks = [diff_check, DOCS_CHECK]
    if any(Path(path).suffix in {'.ts', '.tsx'} or path in {'tsconfig.json', 'package.json', 'package-lock.json'} for path in code):
        checks.append('npm run typecheck')
    dependency_delta = changed_dependencies(root, base) if {'package.json', 'package-lock.json'} & set(code) else set()
    if dependency_delta == {'dependency-cruiser'}:
        covered.update({'package.json', 'package-lock.json'} & set(code))
        if 'python3 engineering/tests/unit/testing/test_test_scope.py' not in checks:
            checks.append('python3 engineering/tests/unit/testing/test_test_scope.py')
    if 'package.json' in code and changed_package_scripts(root, base):
        test = 'engineering/tests/integration/testing/test-runner.test.ts'
        if not (root / test).exists():
            raise ValueError(f'Package scripts changed without the runner test: {test}')
        covered.add('package.json')
        add_reason(reasons, test, 'explicit', 'package.json',
                   'Package test scripts invoke the shared test runner.')
        placements[test].add('linux')

    for changed in code:
        current_path = migration.get(changed, changed)
        if current_path is None:
            covered.add(changed)
            behavioral.add(changed)
            continue
        versions = [(old_dependencies, changed)] if changed in old_dependencies else []
        if current_path in dependencies or (root / current_path).is_file():
            versions.append((dependencies, current_path))
        if versions and all(path in getattr(view, 'type_only', set()) for view, path in versions):
            type_inputs.add(changed)
            covered.add(changed)
        if changed == 'package.json' and configuration['kind'] in {'scripts', 'formatting'}:
            covered.add(changed)
        if changed.endswith('.test.ts'):
            covered.add(changed)
            if (root / changed).exists():
                add_reason(reasons, changed, 'changed-test', changed, 'The test file changed in this PR.')
                placements[changed].add(test_platform(changed))
        seeds = [changed] if current_path == changed else [changed, current_path]
        if changed == CONTROL_SCOPES:
            seeds.append('console/src/server.ts')
        affected = affected_test_paths(old_dependencies, seeds) | affected_test_paths(dependencies, seeds)
        for test, chain in affected.items():
            if (root / test).exists():
                if chain[0] != changed:
                    chain = [changed] + chain
                add_reason(reasons, test, 'static', changed,
                           'A changed module reaches this test through the dependency graph.', chain)
                placements[test].add(test_platform(test))
                covered.add(changed)
                if test not in SCAN_TESTS:
                    behavioral.add(changed)
        for revision, view, seed in [('current', dependencies, current_path), ('base', old_dependencies, changed)]:
            if changed == 'package.json' and configuration['kind'] in {'scripts', 'formatting'}:
                continue
            for owner, platforms in getattr(view, 'artifact_inputs', {}).items():
                consumers = affected_test_paths(view, [owner])
                for platform, inputs in platforms.items():
                    for test, chain in consumers.items():
                        if not (root / test).is_file():
                            continue
                        if seed in inputs or test in affected:
                            placements[test].add(platform)
                            add_reason(reasons, test, 'artifact', changed,
                                       'The shared fixture consumes affected component artifacts.',
                                       [changed, owner, *chain[1:]], revision)
                            covered.add(changed)
                            behavioral.add(changed)
                            if 'npm run package' not in checks:
                                checks.append('npm run package')
        for rule, current_inputs, old_inputs in runtime_rules:
            if changed == 'package.json' and configuration['kind'] in {'scripts', 'formatting'}:
                continue
            if (matches(changed, rule['inputs']) or matches(current_path, rule['inputs'])
                    or current_path in current_inputs or changed in old_inputs):
                chains = [(revision, paths[path]) for revision, paths, path in (
                    ('current', current_inputs, current_path), ('base', old_inputs, changed)) if path in paths]
                def explain(test):
                    if not chains:
                        add_reason(reasons, test, 'explicit', changed, rule['reason'])
                    for revision, chain in chains:
                        path = chain if chain[0] == changed else [changed, *chain]
                        add_reason(reasons, test, 'explicit', changed, rule['reason'], [*path, test], revision)
                covered.add(changed)
                if rule.get('coverage') != 'scan':
                    behavioral.add(changed)
                for test in rule.get('tests', []):
                    if not (root / test).exists():
                        raise ValueError(f'Dynamic rule points to missing test: {test}')
                    explain(test)
                    placements[test].add(test_platform(test))
                for platform, selected in rule.get('platform_tests', {}).items():
                    for test in selected:
                        if not (root / test).exists():
                            raise ValueError(f'Dynamic rule points to missing test: {test}')
                        explain(test)
                        placements[test].add(platform)
                for test in plugin_tests(root, dependencies) if rule.get('plugin_tests') else []:
                    add_reason(reasons, test, 'plugin-host', changed,
                               'All discovered plugin tests exercise the changed shared plugin host.')
                    placements[test].add(test_platform(test))
                if rule.get('plugin_pack'):
                    related = set(plugin_tests(root, dependencies, rule['plugin_pack'])) | set(plugin_tests(root, old_dependencies, rule['plugin_pack']))
                    for test in sorted(related):
                        if (root / test).is_file():
                            add_reason(reasons, test, 'plugin-host', changed, rule['reason'])
                            placements[test].add(test_platform(test))
                for check in rule.get('checks', []):
                    command = {'package': 'npm run package',
                               'workflows': 'python3 engineering/ci/check_workflows.py',
                               'workflows-test': 'python3 engineering/tests/unit/ci/test_workflows.py',
                               'scope': 'python3 engineering/tests/unit/testing/test_test_scope.py',
                               'source-comments-test': 'python3 engineering/tests/unit/architecture/test_source_comments.py',
                               'docs-test': 'python3 engineering/tests/unit/architecture/test_docs.py',
                               'archive-test': 'python3 engineering/tests/unit/release/test_archive_storage.py',
                               'ci-storage': 'python3 engineering/tests/unit/ci/test_ci_storage.py',
                               'pr-validation': 'python3 engineering/tests/unit/ci/test_pr_validation_check.py',
                               'codex-review': 'python3 engineering/tests/unit/ci/test_codex_review.py',
                               'icode-review': 'python3 engineering/tests/unit/ci/test_icode_review.py',
                               'main-autofix': 'python3 engineering/tests/unit/ci/test_main_autofix.py',
                               'main-status': 'python3 engineering/tests/unit/ci/test_main_status.py',
                               'flake-report': 'python3 engineering/tests/unit/ci/test_flake_report.py',
                               'ci-protocol-schema': 'python3 engineering/tests/unit/testing/test_ci_protocol_schema.py',
                               'linux-resource': 'python3 engineering/tests/unit/ci/test_linux_resource.py',
                               'postgres-container': 'python3 engineering/tests/unit/ci/test_postgres_container.py',
                               'observe-benchmark': 'npm run benchmark:observe',
                               'docker': 'docker pull nginx:stable-alpine'}[check]
                    if command not in checks:
                        checks.append(command)

    unclassified = []
    for changed in code:
        if changed in migration and migration[changed] is None:
            continue
        current_path = migration.get(changed, changed)
        path = root / changed
        known = (Path(changed).suffix.lower() in EXECUTABLE_SUFFIXES
                 or Path(changed).name == 'Dockerfile'
                 or changed.startswith('.github/')
                 or changed.endswith(('AGENTS.md', 'SKILL.md'))
                 or any(matches(changed, rule['inputs']) or matches(current_path, rule['inputs']) for rule in DYNAMIC_RULES))
        if not known:
            unclassified.append(f'{changed}: unknown executable/configuration type')
        elif changed not in covered or (Path(changed).suffix in SOURCE_SUFFIXES and changed not in behavioral
                                       and changed not in type_inputs and not changed.endswith('.test.ts')):
            unclassified.append(f'{changed}: no related test or explicit runtime rule')
        if path.exists() and Path(changed).suffix in SOURCE_SUFFIXES and changed not in covered:
            source = path.read_text(errors='replace')
            boundaries = [name for name, pattern in BOUNDARY_PATTERNS.items() if pattern.search(source)]
            if boundaries:
                unclassified.append(f'{changed}: uncovered runtime boundary ({", ".join(boundaries)})')
    if unclassified:
        raise ValueError('Unclassified executable changes:\n  ' + '\n  '.join(sorted(set(unclassified))))

    validate_plugins(root, dependencies)
    gaps = [path for path in code if path not in behavioral and path not in type_inputs
            and not path.endswith('.test.ts') and Path(path).suffix in SOURCE_SUFFIXES]
    tests = {platform: [] for platform in ('linux', 'windows', 'macos')}
    platform_scopes = execution_platform_scopes(root, dependencies)
    for test in sorted(reasons):
        if test in MANUAL_TESTS:
            continue
        for platform in sorted(placements[test] or {test_platform(test)}):
            if platform in platform_scopes.get(test, tests):
                tests[platform].append(test)
    if tests['linux']:
        checks.append(shlex.join(RUNNER + tests['linux']))
    return dict(scope='precise', files=files, tests=tests, checks=checks,
                reasons={test: values for test, values in sorted(reasons.items())}, unclassified=[],
                behavioralGaps=gaps, typeInputs=sorted(type_inputs), configuration=configuration)


def main_delivery_scope(root, components, dependencies, previous, selected):
    from engineering.testing.runtime_inputs import INVENTORY, artifact_closure, artifact_component_ids

    if components == 'smoke':
        smoke_set = set(INTEGRATION_SMOKE_TESTS)
        platforms = execution_platform_scopes(root, dependencies)
        tests = {'linux': set(), 'windows': set(), 'macos': set()}
        for test in selected['tests'].get('linux', ()):
            if test in smoke_set and test not in MANUAL_TESTS and 'linux' in platforms.get(test, tests):
                if not (root / test).is_file():
                    raise ValueError('MAIN smoke selects a missing integration smoke test: ' + test)
                tests['linux'].add(test)
        return tests, {}

    catalog = json.loads((root / INVENTORY).read_text())
    inventory = catalog['components']
    publishable = set(inventory) - set(catalog['excluded'])
    if components == 'all':
        targets = publishable
    elif (not isinstance(components, (list, tuple)) or not components
          or any(not isinstance(component, str) for component in components)
          or len(set(components)) != len(components) or not set(components) <= publishable - {'server-install'}):
        raise ValueError('Invalid MAIN release components')
    else:
        targets = set(components)
    seeds = {}
    for component in sorted(targets):
        inputs = inventory[component]['buildInputs']
        if not inputs or not isinstance(inputs, list):
            raise ValueError('Missing MAIN release component inputs: ' + component)
        for path in inputs:
            if (not isinstance(path, str) or not path or Path(path).is_absolute()
                    or '..' in Path(path).parts or not (root / path).is_file()):
                raise ValueError(f'Invalid MAIN release component input: {component}: {path}')
            seeds.setdefault(path, component)

    tests = {platform: {test for test in items if pr_delivery_category(test)}
             for platform, items in selected['tests'].items()}
    reasons = defaultdict(list)
    platforms = execution_platform_scopes(root, dependencies)

    def include(test, seed, platform, detail, chain=None):
        if not pr_delivery_category(test) or test in MANUAL_TESTS or platform not in platforms.get(test, tests):
            return
        if not (root / test).is_file():
            raise ValueError('MAIN release selects a missing delivery test: ' + test)
        tests[platform].add(test)
        add_reason(reasons, test, 'release-component', seed, detail, chain)

    for test, chain in affected_test_paths(dependencies, sorted(seeds)).items():
        seed = chain[0]
        include(test, seed, test_platform(test), f'{seeds[seed]} is being released and reaches this delivery test.', chain)
    for rule in DYNAMIC_RULES:
        rule_tests = [(test_platform(test), test) for test in rule.get('tests', []) if pr_delivery_category(test)]
        rule_tests += [(platform, test) for platform, names in rule.get('platform_tests', {}).items()
                       for test in names if pr_delivery_category(test)]
        if not rule_tests:
            continue
        paths = dynamic_paths(rule, dependencies, behavioral=True)
        seed = next((path for path in seeds if matches(path, rule['inputs']) or path in paths), None)
        if seed:
            for platform, test in rule_tests:
                include(test, seed, platform, f'{seeds[seed]} is being released. {rule["reason"]}')

    contract = 'engineering/release/contracts/client-platform.ts'
    client_components = artifact_component_ids(root, contract, 'clientPlatformFiles')
    if not client_components <= inventory.keys():
        raise ValueError('Unregistered client platform release component')
    client_targets = targets & client_components
    if client_targets:
        for platform, test in PLATFORM_TESTS.items():
            include(test, contract, platform, 'This installer consumes the released client platform BOM.')
        include('engineering/tests/integration/release/client-package-layout.test.ts', contract, 'linux',
                'The released client platform component participates in package assembly.')

    native_scripts = {path for component in client_components for path in inventory[component]['buildInputs'] if path.endswith('.ps1')}
    shared_input = contract if client_targets else next((path for path in seeds if path in native_scripts), None)
    if not shared_input:
        shared_input = next(iter(selected.get('configuration', {}).get('globalInputs', ())), None)
    if not shared_input:
        target_inputs = artifact_closure(dependencies, seeds) | artifact_closure(previous, seeds)
        shared_input = next((reason['changed'] for test in WINDOWS_INSTALL_TESTS
                             for reason in selected['reasons'].get(test, ())
                             if reason['changed'] in target_inputs), None)
    if shared_input:
        for test in WINDOWS_INSTALL_TESTS:
            include(test, shared_input, 'windows', 'The published artifact includes a native Windows installation input.')
    else:
        for test in WINDOWS_INSTALL_TESTS:
            tests['windows'].discard(test)
            reasons.pop(test, None)
    return tests, dict(reasons)


def legacy_plan(root, files, base):
    checks = [shlex.join(['git', 'diff', '--check', f'{base}...HEAD'])]
    code = [path for path in files if not documentation(path)]
    if not code:
        return dict(scope='docs' if files else 'empty', checks=checks, tests=[])
    owners = set()
    shared = []
    for path in code:
        matched = {name for name, tests in LEGACY_PLUGIN_TESTS.items()
                   if path.startswith(f'src/plugins/business/{name}/') or path in tests}
        owners.update(matched)
        if not matched:
            shared.append(path)
    if shared:
        tests = sorted(path.relative_to(root).as_posix()
                       for folder in ('tests/integration', 'tests/system', 'tests/deployment')
                       for path in root.glob(folder + '/*.test.ts')
                       if path.relative_to(root).as_posix() not in MANUAL_TESTS)
        checks += ['python3 engineering/tests/unit/testing/test_test_scope.py', 'npm run typecheck',
                   'npm run test:fallback', 'npm test', 'npm run test:system',
                   'docker pull nginx:stable-alpine', 'npm run test:deployment', 'npm run package']
        return dict(scope='full', checks=checks, tests=tests)
    all_tests = {path.relative_to(root).as_posix()
                 for folder in ('tests/integration', 'tests/system')
                 for path in root.glob(folder + '/*.test.ts')
                 if path.relative_to(root).as_posix() not in MANUAL_TESTS}
    owned = {test for tests in LEGACY_PLUGIN_TESTS.values() for test in tests}
    required = {test for owner in owners for test in LEGACY_PLUGIN_TESTS[owner]}
    missing = required - all_tests
    if missing:
        raise ValueError('Legacy plugin mapping points to missing tests: ' + ', '.join(sorted(missing)))
    tests = sorted((all_tests - owned) | required)
    checks += ['python3 engineering/tests/unit/testing/test_test_scope.py', 'npm run typecheck',
               shlex.join(RUNNER + tests), 'npm run package']
    return dict(scope='plugins', checks=checks, tests=tests)


def plan(root, files, base, mode='shadow', dependencies=None, old_dependencies=None):
    precise = precise_plan(root, files, base, dependencies, old_dependencies)
    legacy = legacy_plan(root, files, base)
    precise_tests = {test for selected in precise['tests'].values() for test in selected}
    legacy_tests = set(legacy['tests'])
    comparison = dict(common=sorted(precise_tests & legacy_tests),
                      legacyOnly=sorted(legacy_tests - precise_tests),
                      preciseOnly=sorted(precise_tests - legacy_tests))
    execution = precise if mode == 'precise' else dict(
        scope='shadow', checks=list(dict.fromkeys(legacy['checks'] + precise['checks'])),
        tests=legacy['tests'], platforms={
            'windows': bool(legacy_tests or precise['tests']['windows']),
            'macos': bool(legacy_tests or precise['tests']['macos']),
        })
    return dict(mode=mode, scope=execution['scope'], checks=execution['checks'],
                precise=precise, legacy=legacy, comparison=comparison, execution=execution)
