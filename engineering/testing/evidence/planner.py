# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import hashlib
import json
import math
import os
import re
import shlex
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from engineering.architecture.change_facts import collect_change_facts
from engineering.testing.container_inputs import CONSUMERS, passed as passed_result
from engineering.testing.test_scope import (
    CONTROL_SCOPES,
    DOCS_CHECK,
    DYNAMIC_RULES,
    HANDOVER_TEST,
    LINUX_NODE_SUPERVISOR_TEST,
    MANUAL_TESTS,
    PUBLIC_CHECKS,
    PUBLIC_TESTS,
    RUNNER,
    VERSION_DECLARATIONS_TEST,
    VERSIONS_PATH,
    base_graph,
    changed_files,
    classify_changes,
    documentation,
    dynamic_dependencies,
    git,
    graph,
    matches,
    path_match_cache,
    plugin_tests,
    pr_delivery_category,
    precise_plan,
    registered_platform_scopes,
    scoped_dependencies,
    source_graph,
)

from .declaration import (
    cancelled_without_jobs_proof,
    declaration_jobs_did_not_execute,
    metadata_revalidation,
    requirements_from_body,
    validate_pr_gate_requirements,
)
from .identity import (
    ARTIFACT_FILES,
    ARTIFACT_TESTS,
    BROWSER_SHARDS,
    BROWSER_SPLIT_SECONDS,
    BROWSER_SUPPORT_INPUTS,
    BROWSER_TESTS,
    BUILD_ENV,
    CAPACITY_TESTS,
    CI_PROTOCOL,
    COMMON_INPUTS,
    DOCKER_RESOURCE_INPUTS,
    EXECUTION_ENTRIES,
    FINGERPRINT_VERSION,
    FUNCTIONAL_SECONDS,
    FUNCTIONAL_SHARDS,
    HISTORY_INPUTS,
    HOSTED_RUNNERS,
    L2_DELIVERY_TESTS,
    L2_DELIVERY_WORKFLOW,
    LANES,
    LINUX_INSTALL_IMAGE,
    LINUX_INSTALL_TEST,
    PLATFORMS,
    PR_FUNCTIONAL_SHARDS,
    PUBLIC_SELFTESTS,
    PUBLIC_SHARDS,
    PUBLIC_SPLIT_SECONDS,
    PUBLICATION_CONSUMERS,
    PUBLICATION_KEYS,
    PUBLICATIONS,
    RUNTIME,
    SCHEMA,
    SELF_HOSTED_ENVIRONMENT,
    TRUSTED_EXECUTOR_INPUTS,
    UNIFIED_UPGRADE_TEST,
    WINDOWS_CONTRACT_SELFTESTS,
    WINDOWS_CONTRACT_SHARDS,
    WINDOWS_CONTRACT_SPLIT_SECONDS,
    _PLAYWRIGHT_PATTERN,
    changed_execution_inputs,
    decode_inputs,
    digest,
    environment_identity,
    execution_runner_pool,
    input_manifest,
    plan_digest,
    quarantined_tests,
    registered_tests,
    selection_identity,
    unit_environments_equal,
    unit_id,
    unit_lane,
    validation_digest,
)


def _uses_browser(root, unit):
    key = unit.get('key', '')
    if key in BROWSER_TESTS:
        return True
    inputs = unit.get('inputs')
    if isinstance(inputs, dict) and any(path in BROWSER_SUPPORT_INPUTS for path in inputs):
        return True
    if not key.endswith('.test.ts'):
        return False
    candidate = root / key
    if not candidate.is_file():
        return False
    return bool(_PLAYWRIGHT_PATTERN.search(candidate.read_text(encoding='utf-8')))


def _balance_groups(units, shard_count):
    groups = [[] for _ in range(min(shard_count, len(units)))]
    costs = [0.0] * len(groups)
    for unit in sorted(units, key=lambda u: (-FUNCTIONAL_SECONDS.get(u['key'], 10), unit_id(u))):
        index = min(range(len(groups)), key=lambda i: (costs[i], i))
        groups[index].append(unit)
        costs[index] += FUNCTIONAL_SECONDS.get(unit['key'], 10)
    return groups


def _linux_browser_shards(consumers):
    if (len(consumers) >= BROWSER_SHARDS
            and sum(FUNCTIONAL_SECONDS.get(u['key'], 10) for u in consumers) >= BROWSER_SPLIT_SECONDS):
        return _balance_groups(consumers, BROWSER_SHARDS)
    return [consumers] if consumers else []


def execution_groups(units, platform, lane, *, functional_shards=None):
    if platform == 'linux' and lane == 'upgrade':
        preparations = [u for u in units if u['key'].startswith('prepare:browser:')]
        standalone = [u for u in units if u['key'] == UNIFIED_UPGRADE_TEST]
        consumers = sorted((u for u in units if u not in preparations and u not in standalone), key=unit_id)
        groups = [[p for p in preparations if p.get('prepares') == u['key']] + [u] for u in consumers]
        if any(len(group) != 2 for group in groups) or sum(map(len, groups)) + len(standalone) != len(units):
            raise ValueError('Each isolated upgrade worker requires its own browser preparation')
        return groups + [[u] for u in standalone]
    if platform == 'linux' and lane == 'browser':
        preparations = [u for u in units if u['key'].startswith('prepare:browser:')]
        consumers = sorted((u for u in units if u not in preparations), key=unit_id)
        consumer_groups = _linux_browser_shards(consumers)
        if len(consumer_groups) > 1:
            if not preparations:
                return consumer_groups
            groups = [[p for p in preparations if p.get('prepares') == f'shard-{idx}'] + group
                      for idx, group in enumerate(consumer_groups, 1)]
            if any(len(group) != len(consumer_groups[idx]) + 1 for idx, group in enumerate(groups)) or sum(map(len, groups)) != len(units):
                raise ValueError('Each isolated browser shard requires its own browser preparation')
            return groups
        return [units]
    if platform == 'linux' and lane == 'public':
        remaining = [u for u in units if u['key'] not in PUBLIC_SELFTESTS]
        if (len(remaining) >= PUBLIC_SHARDS
                and sum(FUNCTIONAL_SECONDS.get(u['key'], 10) for u in remaining) >= PUBLIC_SPLIT_SECONDS):
            regular = _balance_groups(remaining, PUBLIC_SHARDS)
        else:
            regular = [remaining] if remaining else []
        isolated = [[u for u in units if u['key'] == key] for key in PUBLIC_SELFTESTS]
        return [group for group in (*regular, *isolated) if group]
    if platform == 'windows' and lane == 'contract':
        remaining = sorted((u for u in units if u['key'] not in WINDOWS_CONTRACT_SELFTESTS), key=unit_id)
        if (len(remaining) >= 2
                and sum(FUNCTIONAL_SECONDS.get(u['key'], 10) for u in remaining) >= WINDOWS_CONTRACT_SPLIT_SECONDS):
            regular = _balance_groups(remaining, WINDOWS_CONTRACT_SHARDS)
        else:
            regular = [remaining] if remaining else []
        isolated = [sorted((u for u in units if WINDOWS_CONTRACT_SELFTESTS.get(u['key']) == group), key=unit_id)
                    for group in dict.fromkeys(WINDOWS_CONTRACT_SELFTESTS.values())]
        return [group for group in (*regular, *isolated) if group]
    if platform == 'linux' and lane == 'install':
        pulls = [u for u in units if u['command'][:3] == ['docker', 'pull', LINUX_INSTALL_IMAGE]]
        tests = sorted((u for u in units if u not in pulls), key=unit_id)
        if not tests:
            return [pulls] if pulls else []
        groups = []
        for u in tests:
            if u['key'] == LINUX_INSTALL_TEST and pulls:
                groups.append([*pulls, u])
            else:
                groups.append([u])
        if pulls and not any(u['key'] == LINUX_INSTALL_TEST for u in tests):
            groups.insert(0, pulls)
        return groups
    if platform == 'windows' and lane == 'install':
        return [[u] for u in sorted(units, key=unit_id)]
    if platform != 'linux' or lane != 'functional':
        return [units]
    repo_root = Path(__file__).resolve().parents[3]
    shard_limit = FUNCTIONAL_SHARDS if functional_shards is None else functional_shards
    groups = [[] for _ in range(min(shard_limit, len(units)))]
    costs = [0.0] * len(groups)
    browser_costs = [0.0] * len(groups)
    browser_units = [u for u in units if _uses_browser(repo_root, u)]
    other_units = [u for u in units if not _uses_browser(repo_root, u)]
    for unit in sorted(browser_units, key=lambda u: (-FUNCTIONAL_SECONDS.get(u['key'], 10), unit_id(u))):
        index = min(range(len(groups)), key=lambda i: (browser_costs[i], costs[i], i))
        cost = FUNCTIONAL_SECONDS.get(unit['key'], 10)
        groups[index].append(unit)
        browser_costs[index] += cost
        costs[index] += cost
    for unit in sorted(other_units, key=lambda u: (-FUNCTIONAL_SECONDS.get(u['key'], 10), unit_id(u))):
        index = min(range(len(groups)), key=lambda i: (costs[i], i))
        groups[index].append(unit)
        costs[index] += FUNCTIONAL_SECONDS.get(unit['key'], 10)
    return groups


def schedule(plan):
    jobs = []
    ids = [unit_id(u) for u in plan['units']]
    if len(ids) != len(set(ids)): raise ValueError('Duplicate necessary unit')
    for platform in PLATFORMS:
        for lane in LANES:
            units = [u for u in plan['units'] if u['platform'] == platform and u['lane'] == lane]
            if not units: continue
            requires = (['linux:build'] if lane == 'upgrade' and all(u['key'] == UNIFIED_UPGRADE_TEST for u in units) else
                        ['linux:build'] if lane == 'container' and any('build' in u.get('consumes', []) for u in units) else
                        ['linux:' + next(name for name, value in PUBLICATIONS.items() if value['lane'] == lane)] if lane in ('upgrade', 'product') else
                        ['linux:build'] if lane in ('install', 'handover', *PUBLICATIONS) else [])
            if not requires and any(u.get('consumes') for u in units):
                raise ValueError('Source execution lane cannot consume producer artifacts')
            values = [u.get('conditions', {}).get('runner',
                      HOSTED_RUNNERS[platform] if execution_runner_pool(platform, lane, plan.get('runnerPool', 'self-hosted')) == 'hosted'
                      else PLATFORMS[platform][1]) for u in units]
            runners = {tuple(value) if isinstance(value, list) else value for value in values}
            if len(runners) != 1:
                raise ValueError('Execution lane has inconsistent runners')
            runner = next(iter(runners))
            functional_shards = FUNCTIONAL_SHARDS
            if platform == 'linux' and lane == 'functional' and plan.get('gateScope') == 'pr' and not plan.get('full'):
                seconds = math.fsum(FUNCTIONAL_SECONDS.get(unit['key'], 10) for unit in units)
                functional_shards = min(FUNCTIONAL_SHARDS, max(PR_FUNCTIONAL_SHARDS, math.ceil(seconds / 600)))
            groups = execution_groups(units, platform, lane, functional_shards=functional_shards)
            regular_count = (sum(1 for g in groups if g[0]['key'] not in PUBLIC_SELFTESTS)
                             if platform == 'linux' and lane == 'public'
                             else sum(1 for g in groups if g[0]['key'] not in WINDOWS_CONTRACT_SELFTESTS)
                             if platform == 'windows' and lane == 'contract'
                             else len(groups))
            regular_index = 0
            for index, group in enumerate(groups, 1):
                if platform == 'linux' and lane == 'public':
                    selftest = PUBLIC_SELFTESTS.get(group[0]['key'])
                    if selftest is not None:
                        name = selftest
                    else:
                        regular_index += 1
                        name = f'public-{regular_index}' if regular_count > 1 else 'public'
                elif platform == 'windows' and lane == 'contract':
                    selftest = WINDOWS_CONTRACT_SELFTESTS.get(group[0]['key'])
                    if selftest is not None:
                        name = selftest
                    else:
                        regular_index += 1
                        name = f'contract-{regular_index}' if regular_count > 1 else 'contract'
                else:
                    name = f'{lane}-{index}' if len(groups) > 1 else lane
                jobs.append({'id': platform + ':' + name, 'group': name, 'platform': platform, 'lane': lane,
                             'runner': list(runner) if isinstance(runner, tuple) else runner,
                             'runnerPool': 'self-hosted' if isinstance(runner, tuple) else 'hosted',
                             'units': [unit_id(u) for u in group], 'requires': requires,
                             'postgres': not (plan.get('versionOnly', False) and all(
                                 u['key'] == VERSION_DECLARATIONS_TEST or u['command'][:2] == ['git', 'diff']
                                 for u in group))})
    job_ids = {j['id'] for j in jobs}
    if any(dep not in job_ids for j in jobs for dep in j['requires']):
        raise ValueError('Missing artifact producer in necessary plan')
    if sorted(x for j in jobs for x in j['units']) != sorted(ids):
        raise ValueError('Incomplete or duplicate assignment')
    return jobs


def closure(dependencies, seeds):
    found, pending = set(), list(seeds)
    while pending:
        item = pending.pop()
        if item not in found:
            found.add(item)
            pending.extend(dependencies.get(item, []))
    return found


def rule_consumes_test(root, test, rule, dependencies, previous):
    selected = rule.get('tests', []) + [t for ts in rule.get('platform_tests', {}).values() for t in ts]
    if test in selected:
        return True
    if rule.get('plugin_tests') or rule.get('plugin_pack'):
        pack = rule.get('plugin_pack')
        return test in plugin_tests(root, dependencies, pack) or test in plugin_tests(root, previous, pack)
    return False


def execution_rule_index(root, dependencies, previous):
    index, plugins = {}, {}
    for rule in DYNAMIC_RULES:
        consumers = set(rule.get('tests', []))
        consumers.update(t for ts in rule.get('platform_tests', {}).values() for t in ts)
        if rule.get('plugin_tests') or rule.get('plugin_pack'):
            pack = rule.get('plugin_pack')
            if pack not in plugins:
                plugins[pack] = set(plugin_tests(root, dependencies, pack)) | set(plugin_tests(root, previous, pack))
            consumers.update(plugins[pack])
        for test in consumers:
            index.setdefault(test, []).append(rule)
    return index


def common_input_paths(dependencies, previous, inventory):
    return (closure(dependencies, EXECUTION_ENTRIES) | closure(previous, EXECUTION_ENTRIES)
            | {p for p in inventory if matches(p, COMMON_INPUTS)})


def execution_dependencies(root, test, dependencies, previous, *, rules=None, platform=None):
    paths = closure(scoped_dependencies(dependencies, test), [test]) | closure(scoped_dependencies(previous, test), [test])
    from engineering.testing.runtime_inputs import consumer_inputs
    paths.update(consumer_inputs(dependencies, paths, platform))
    paths.update(consumer_inputs(previous, paths, platform))
    selected = rules if rules is not None else [rule for rule in DYNAMIC_RULES
        if rule_consumes_test(root, test, rule, dependencies, previous)]
    for rule in selected:
        paths.update(dynamic_dependencies(rule, dependencies))
        paths.update(dynamic_dependencies(rule, previous))
    return paths


def input_paths(root, test, dependencies, previous, inventory, execution_paths=None, *, rules=None, common_paths=None):
    paths = set(execution_paths if execution_paths is not None else execution_dependencies(root, test, dependencies, previous, rules=rules))
    if any(getattr(item, 'scopes', None) and item.scopes['composition'] in closure(item, [test])
           for item in (dependencies, previous)):
        paths.add(CONTROL_SCOPES)
    paths.update(common_paths if common_paths is not None else common_input_paths(dependencies, previous, inventory))
    patterns = []
    selected = rules if rules is not None else [rule for rule in DYNAMIC_RULES
        if rule_consumes_test(root, test, rule, dependencies, previous)]
    for rule in selected:
        patterns += rule['inputs'] + rule.get('evidence_inputs', [])
    paths.update(p for p in inventory if matches(p, patterns))
    return sorted(p for p in paths if not p.startswith('node_modules/'))


def parse_main_release_scope(scope):
    if scope in ('all', 'smoke'):
        return scope
    components = tuple(scope.split(','))
    if len(set(components)) != len(components) or any(item in ('all', 'smoke') or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', item) for item in components):
        raise ValueError('Invalid MAIN publication component scope')
    return components


def read_main_release_scope(root, commit):
    script = """
import { mainScope } from './engineering/release/publish-main-versions.ts';
process.stdout.write(mainScope(process.argv[1]));
"""
    return parse_main_release_scope(subprocess.check_output(
        ['node', '--import', 'tsx', '--input-type=module', '-e', script, commit], cwd=root, text=True, timeout=240))


def plan_graphs(root, base):
    with ThreadPoolExecutor(max_workers=2) as workers:
        current = workers.submit(graph, root)
        previous = workers.submit(base_graph, root, base)
        return current.result(), previous.result()


REASON_GROUPING_ROWS = 100_000
REASON_GROUPING_PATH_ENTRIES = 500_000
STATIC_GROUP_SIZE = 32


def _selection_reasons(reasons, units):
    if (sum(map(len, reasons.values())) <= REASON_GROUPING_ROWS
            and sum(len(row.get('path', ())) for rows in reasons.values() for row in rows) <= REASON_GROUPING_PATH_ENTRIES):
        return reasons
    inputs = {}
    for unit in units:
        inputs.setdefault(unit['key'], []).append(unit['inputs'])
    result = {}
    for test, rows in reasons.items():
        shared, groups = {}, []
        for reason in rows:
            path = reason.get('path', ())
            changed = reason['changed']
            if (reason['kind'] != 'static' or len(path) < 3 or path[0] != changed or path[-1] != test
                    or test not in inputs or not all(changed in files for files in inputs[test])):
                groups.append([reason])
                continue
            key = (reason['detail'], reason.get('revision'), tuple(path[1:]))
            if key not in shared or len(shared[key]) == STATIC_GROUP_SIZE:
                shared[key] = []
                groups.append(shared[key])
            shared[key].append(reason)
        result[test] = []
        for first, *others in groups:
            if others:
                siblings = json.dumps([other['changed'] for other in others], ensure_ascii=False, separators=(',', ':'))
                first = dict(first, detail=f"{first['detail']} Other changed inputs with the same path suffix: {siblings}")
            result[test].append(first)
    return result


@path_match_cache()
def make_plan(root, base, pr, repository, mode='shadow', committed=True, body='', runner_pool='self-hosted', full=False,
              excluded_platforms=(), control_capacity=False, candidate=None, executor=None, pr_gate=None, main_prepublication=False,
              side_upgrades=False, main_release_scope=None, main_full_reason=None, l2_delivery=False):
    started = time.monotonic()
    if main_prepublication and side_upgrades:
        raise ValueError('Prepublication and advisory upgrade scopes are mutually exclusive')
    if side_upgrades and (pr or pr_gate):
        raise ValueError('Advisory upgrade regression is not a PR gate')
    pr_gate = bool(pr) if pr_gate is None else pr_gate
    if l2_delivery and (pr or pr_gate or candidate or main_prepublication or side_upgrades or mode != 'inherit'):
        raise ValueError('L2 delivery requires its own frozen main plan')
    if main_release_scope is not None and (not main_prepublication or pr_gate or pr or candidate):
        raise ValueError('Frozen MAIN publication scope requires a MAIN prepublication plan')
    if main_full_reason is not None and (main_release_scope is None or not full or main_full_reason not in ('requested', 'no-baseline')):
        raise ValueError('Invalid full MAIN prepublication reason')
    base = git(root, 'rev-parse', base).strip()
    head = git(root, 'rev-parse', 'HEAD').strip()
    if candidate and (candidate['commit'] != head or candidate['base'] != base):
        raise ValueError('Plan does not match the materialized merge candidate')
    if executor is None and os.getenv('ICODE_CI_MERGED_PR_REUSE') == 'true':
        executor = os.getenv('ICODE_CI_EXECUTOR_SHA')
        if not isinstance(executor, str) or not re.fullmatch('[a-f0-9]{40}', executor):
            raise ValueError('Main evidence reuse requires an immutable trusted executor')
    executor_inputs = {}
    if candidate:
        if not isinstance(executor, str) or not re.fullmatch('[a-f0-9]{40}', executor):
            raise ValueError('Candidate requires an immutable trusted executor')
    if executor:
        for entry in git(root, 'ls-tree', '-r', '-z', executor).split('\0'):
            if entry:
                meta, path = entry.split('\t', 1)
                if matches(path, TRUSTED_EXECUTOR_INPUTS):
                    executor_inputs[path] = meta.split()[2]
    files = changed_files(root, base, committed)
    change_kind = classify_changes(root, files, base, committed,
                                   require_standalone_application_versions=pr_gate)
    versions_only = change_kind == 'versions' and pr_gate and not (full or main_prepublication or side_upgrades or control_capacity)
    main_version_refresh = (main_release_scope is not None and not full and VERSIONS_PATH in files
                            and (change_kind == 'versions' or classify_changes(root, [VERSIONS_PATH], base, committed) == 'versions'))
    scope_files = [path for path in files if path != VERSIONS_PATH] if main_version_refresh else files
    code = full or side_upgrades or l2_delivery or not versions_only and any(not documentation(p) for p in scope_files)
    requirements = requirements_from_body(body)
    if versions_only:
        entries = [VERSION_DECLARATIONS_TEST, *EXECUTION_ENTRIES,
                   *[ref['file'] for item in requirements for ref in item['tests']]]
        dependencies, previous = source_graph(root, entry_points=entries), {}
        selected = dict(scope='versions', files=files,
                        checks=[shlex.join(['git', 'diff', '--check', f'{base}...HEAD'])],
                        tests={'linux': [VERSION_DECLARATIONS_TEST], 'windows': [], 'macos': []},
                        reasons={VERSION_DECLARATIONS_TEST: [{'kind': 'versions', 'changed': files[0],
                                  'detail': 'Only existing version values changed; validate actual declarations and dependencies.'}]},
                        configuration={'globalInputs': [], 'scripts': [], 'kind': 'none'}, typeInputs=[])
    else:
        dependencies, previous = plan_graphs(root, base) if code or main_release_scope is not None else ({}, {})
        selected = precise_plan(root, scope_files, base, dependencies, previous)
        if main_version_refresh:
            selected['tests']['linux'].append(VERSION_DECLARATIONS_TEST)
            selected['reasons'].setdefault(VERSION_DECLARATIONS_TEST, []).append({
                'kind': 'versions', 'changed': VERSIONS_PATH, 'detail': 'Validate legal version increments and authored dependencies.'})
    inventory = set(git(root, 'ls-files', '-z').split('\0')) - {''}
    if not committed:
        inventory.update(git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0'))
        inventory.discard('')
    inventory.update(p for p in previous)
    inventory.update(files)
    executable = sorted(p for p in inventory if not documentation(p))
    build_inputs = set()
    publication_inputs = {name: set() for name in PUBLICATIONS}
    tests = {p: set(ts) for p, ts in selected['tests'].items()}
    from engineering.testing.test_scope import artifact_test_platforms, execution_platform_scopes
    platform_scopes = execution_platform_scopes(root, dependencies)
    artifact_platforms = artifact_test_platforms(dependencies)
    if pr_gate:
        validate_pr_gate_requirements(requirements)
    for item in requirements:
        for ref in item['tests']:
            if not (root / ref['file']).is_file():
                raise ValueError('PR explanation references a missing test: ' + ref['file'])
            if ref['platform'] not in platform_scopes.get(ref['file'], tests):
                raise ValueError('PR explanation references the wrong platform: ' + ref['file'])
            tests[ref['platform']].add(ref['file'])
    commands = [shlex.split(c) for c in selected['checks'] if not c.startswith(shlex.join(RUNNER))]
    commands += [shlex.split(c) for item in requirements for c in item.get('checks', [])]
    if not committed:
        commands += [['git', 'diff', '--check', 'HEAD'], ['git', 'diff', '--cached', '--check']]
    if requirements and not code and not versions_only:
        commands.append(['npm', 'run', 'package'])
    if code and not l2_delivery:
        for test in PUBLIC_TESTS:
            if not (root / test).is_file():
                raise ValueError(f'Missing public protection: {test}')
        tests['linux'].update(PUBLIC_TESTS)
        commands += [shlex.split(c) for c in PUBLIC_CHECKS] + [['python3', 'engineering/tests/unit/testing/test_ci_evidence.py']]
        commands += [['npm', 'run', 'typecheck']]
    if code or main_release_scope is not None:
        build_inputs = closure(dependencies, ['engineering/release/build/package.ts']) | closure(previous, ['engineering/release/build/package.ts'])
        build_entry_inputs = set(build_inputs)
        build_inputs.update(common_input_paths(dependencies, previous, inventory))
        build_inputs.update(p for p in inventory if matches(p, ['framework/client/installation/src/**', 'framework/client/core/examples/extensions/samples/**']))
        build_inputs.update(p for p in inventory if matches(p, ['.agents/skills/requirement-discussion/**', '.agents/skills/team-collaboration-release-tracking/**', '.agents/skills/collaboration-workflow-orchestrate/**', '.agents/skills/teams-configuration/**', '.agents/skills/teams-collaboration/**', '.agents/skills/teams-domain-sharing/**']))
        for name, publication in PUBLICATIONS.items():
            entry = publication['command'][3]
            publication_inputs[name] = (closure(dependencies, [entry]) | closure(previous, [entry])
                                       | common_input_paths(dependencies, previous, inventory))
            for rule in DYNAMIC_RULES:
                if name in rule.get('publication_inputs', []):
                    publication_inputs[name].update(p for p in inventory if matches(p, rule['inputs']))
                    publication_inputs[name].update(dynamic_dependencies(rule, dependencies))
                    publication_inputs[name].update(dynamic_dependencies(rule, previous))
        if os.getenv('ICODE_RELEASE_PLAN_FILE'):
            raise ValueError('External incremental release plans are not supported by PR evidence')
        broad_inputs = selected['configuration']['globalInputs']
        broad = not l2_delivery and (full or bool(broad_inputs))
        if broad:
            for path in registered_tests(root):
                name = path.relative_to(root).as_posix()
                if name in MANUAL_TESTS:
                    continue
                from engineering.testing.test_scope import test_platform
                for platform in artifact_platforms.get(name, {test_platform(name)}):
                    tests[platform].add(name)
                selected['reasons'].setdefault(name, []).extend(
                    {'kind': 'execution-config', 'changed': path,
                     'detail': 'Runtime dependency/compiler configuration affects this test.'}
                    for path in broad_inputs)
        for rule in DYNAMIC_RULES:
            for name in rule.get('tests', []) + [t for ts in rule.get('platform_tests', {}).values() for t in ts]:
                if not (root / name).is_file():
                    raise ValueError(f'Stale dynamic test reference: {name}')
        if mode == 'shadow':
            from engineering.testing.test_scope import test_platform
            tests['linux'].update(p.relative_to(root).as_posix()
                                  for p in registered_tests(root, ('integration', 'system'))
                                  if p.relative_to(root).as_posix() not in MANUAL_TESTS
                                  and test_platform(p.relative_to(root).as_posix()) == 'linux')
    if l2_delivery:
        tests = {'linux': set(L2_DELIVERY_TESTS), 'windows': set(), 'macos': set()}
        commands = []
    if main_release_scope == 'smoke' and full:
        from engineering.testing.scope.rules import INTEGRATION_SMOKE_TESTS
        for platform, candidates in tests.items():
            candidates.difference_update({test for test in candidates if pr_delivery_category(test)})
        for test in INTEGRATION_SMOKE_TESTS:
            if test not in MANUAL_TESTS and 'linux' in platform_scopes.get(test, tests) and (root / test).is_file():
                tests['linux'].add(test)
    elif main_release_scope is not None and not full:
        from engineering.testing.test_scope import main_delivery_scope
        delivery, added_reasons = main_delivery_scope(root, main_release_scope, dependencies, previous, {**selected, 'tests': tests})
        for platform, candidates in tests.items():
            candidates.difference_update({test for test in candidates if pr_delivery_category(test)})
            candidates.update(delivery[platform])
        for test, reasons in added_reasons.items():
            selected['reasons'].setdefault(test, []).extend(reasons)
    for selected_tests in tests.values():
        selected_tests.difference_update(CAPACITY_TESTS)
    if control_capacity:
        tests['linux'].update(CAPACITY_TESTS)
    quarantine = quarantined_tests(root)
    declared = {ref['file'] for item in requirements for ref in item.get('tests', [])}
    protected = set(PUBLIC_TESTS) | declared
    conflicts = sorted(set(quarantine) & protected)
    if conflicts:
        raise ValueError('Quarantined protected test: ' + ', '.join(conflicts))
    for platform, selected_tests in tests.items():
        selected_tests.difference_update(test for test, entry in quarantine.items()
                                        if platform in entry['lanes'])
    for platform, selected_tests in tests.items():
        selected_tests.difference_update(test for test in list(selected_tests)
                                        if platform not in platform_scopes.get(test, tests))
    deferred_delivery = []
    if pr_gate:
        for platform, selected_tests in tests.items():
            removed = {test for test in selected_tests if pr_delivery_category(test)}
            deferred_delivery.extend({'file': test, 'platform': platform, 'category': pr_delivery_category(test)}
                                     for test in sorted(removed))
            selected_tests.difference_update(removed)
        commands = [command for command in commands if command != ['npm', 'run', 'package']]
    deferred_side = []
    if main_prepublication:
        for platform, selected_tests in tests.items():
            removed = selected_tests.intersection((UNIFIED_UPGRADE_TEST,)) if platform in ('linux', 'windows') else set()
            deferred_side.extend({'file': test, 'platform': platform, 'category': 'client-upgrade-fixture',
                                  'workflow': '.github/workflows/main-upgrade-lab.yml'}
                                 for test in sorted(removed) if platform not in excluded_platforms)
            selected_tests.difference_update(removed)
    if side_upgrades:
        tests = {platform: {test for test in (UNIFIED_UPGRADE_TEST,)
                            if platform in platform_scopes.get(test, ())} if platform in ('linux', 'windows') else set()
                 for platform in tests}
        commands = []
    if main_release_scope is not None or code and ((not pr_gate and (full or set(files) & build_entry_inputs)) or any(t in ARTIFACT_TESTS for ts in tests.values() for t in ts)):
        commands.append(['npm', 'run', 'package'])
    if 'operations/tests/system/applications/deployment/business-ingress.test.ts' in tests['linux']:
        commands.append(['docker', 'pull', 'nginx:stable-alpine'])
    if LINUX_INSTALL_TEST in tests['linux']:
        if (root / 'framework/tests/fixtures/client/linux-client-install/Dockerfile').read_text().splitlines()[:2] != [
                'ARG ICODE_BASE_IMAGE=' + LINUX_INSTALL_IMAGE, 'FROM ${ICODE_BASE_IMAGE}']:
            raise ValueError('Linux install container base differs from CI provenance contract')
        commands.append(['docker', 'pull', LINUX_INSTALL_IMAGE])
    for publication in PUBLICATIONS.values():
        if any(set(publication['consumers']).intersection(ts) for platform, ts in tests.items() if platform not in excluded_platforms):
            commands.append(publication['command'])
    if runner_pool not in ('self-hosted', 'hosted'):
        raise ValueError('Unknown runner pool')
    runners = ({platform: values[1] for platform, values in PLATFORMS.items()}
               if runner_pool == 'self-hosted' else HOSTED_RUNNERS)
    units = []
    input_digests = {}
    input_manifests = {}
    def input_digest(path):
        if path not in input_digests:
            input_digests[path] = (hashlib.sha256((root / path).read_bytes()).hexdigest()
                                   if (root / path).is_file() else None)
        return input_digests[path]

    def add(key, platform, command, paths, public=False, docker_required=False, history=False):
        paths = set(paths)
        if platform == 'linux':
            paths.update(p for p in inventory if matches(p, ['engineering/ci/self-hosted/*linux*',
                'engineering/ci/self-hosted/postgres-container.py']))
        if platform == 'windows':
            paths.update(p for p in inventory if matches(p, ['engineering/ci/self-hosted/*windows*',
                'engineering/ci/self-hosted/environment.json', 'engineering/ci/self-hosted/verify-job-environment.py']))
        manifest_paths = tuple(sorted(paths))
        if manifest_paths not in input_manifests:
            input_manifests[manifest_paths] = input_manifest({p: input_digest(p) for p in manifest_paths})
        inputs = input_manifests[manifest_paths]
        pool = execution_runner_pool(platform, unit_lane({'key': key, 'platform': platform, 'command': command}), runner_pool)
        runner = HOSTED_RUNNERS[platform] if pool == 'hosted' else runners[platform]
        conditions = {'protocol': CI_PROTOCOL, 'platform': platform, 'runner': runner, 'runnerPool': pool, 'node': RUNTIME,
                      'python': '3.14', 'command': command,
                      'dockerRequired': docker_required,
                      'environment': {key: os.getenv(key) for key in BUILD_ENV}}
        if history:
            conditions['git'] = {'base': base, 'head': head}
        if executor:
            conditions['executorInputs'] = executor_inputs
        units.append({'key': key, 'platform': platform, 'command': command, 'public': public,
                      'inputs': inputs, 'conditions': conditions,
                      'fingerprint': digest({'inputs': inputs, 'conditions': conditions})})
    seen = set()
    for command in commands:
        if tuple(command) in seen:
            continue
        seen.add(tuple(command))
        key = 'check:' + shlex.join(command)
        paths = (sorted(inventory | set(files)) if shlex.join(command) == DOCS_CHECK
                 else files if command[:2] == ['git', 'diff']
                 else sorted(build_inputs) if command == ['npm', 'run', 'package']
                 else sorted(publication_inputs[PUBLICATION_KEYS[key]]) if key in PUBLICATION_KEYS else executable)
        add(key, 'linux', command, paths, command[0] in ('git', 'python3'), docker_required=command[0] == 'docker',
            history=command[0] == 'git' or command[0] == 'python3' and matches(command[1], HISTORY_INPUTS))
    excluded_platforms = set(excluded_platforms)
    unknown_exclusions = excluded_platforms - {'macos'}
    if unknown_exclusions:
        raise ValueError('Unknown excluded platforms: ' + ', '.join(sorted(unknown_exclusions)))
    rule_index = execution_rule_index(root, dependencies, previous) if any(tests.values()) else {}
    common_paths = common_input_paths(dependencies, previous, inventory) if any(tests.values()) else set()
    for platform, selected_tests in tests.items():
        if platform in excluded_platforms:
            continue
        if platform != 'linux' and selected_tests:
            selected_tests.add('framework/tests/integration/business-host/plugin-isolation.test.ts')
        if platform != 'linux' and selected_tests:
            add('check:npm run typecheck', platform, ['npm', 'run', 'typecheck'], executable)
        for test in sorted(selected_tests):
            rules = rule_index.get(test, [])
            execution_paths = execution_dependencies(root, test, dependencies, previous, rules=rules, platform=platform)
            paths = input_paths(root, test, dependencies, previous, inventory, execution_paths,
                                rules=rules, common_paths=common_paths)
            if test in PUBLIC_TESTS:
                paths = sorted(set(paths) | set(executable))
            if test in L2_DELIVERY_TESTS:
                paths = sorted(set(paths) | {L2_DELIVERY_WORKFLOW, 'engineering/ci/main_delivery.py'})
            add(test, platform, RUNNER + [test], paths, test in PUBLIC_TESTS,
                docker_required=platform == 'linux' and bool(execution_paths & DOCKER_RESOURCE_INPUTS),
                history=test not in L2_DELIVERY_TESTS and any(matches(path, HISTORY_INPUTS) for path in execution_paths))
    for unit in units:
        unit['lane'] = unit_lane(unit)
        unit['consumes'] = (['build', PUBLICATION_CONSUMERS[unit['key']]] if unit['key'] in PUBLICATION_CONSUMERS else
                            ['build'] if unit['key'] in ARTIFACT_TESTS or unit['key'] in PUBLICATION_KEYS else [])
    for platform in PLATFORMS:
        for lane in ('browser', 'upgrade', 'product'):
            if any(u['platform'] == platform and u['lane'] == lane for u in units):
                if runner_pool == 'hosted' or platform == 'macos':
                    command = ['node', 'node_modules/playwright/cli.js', 'install']
                    if platform == 'linux': command.append('--with-deps')
                    command.append('chromium')
                else:
                    command = ['node', 'engineering/ci/self-hosted/verify-browser.mjs']
                paths = common_input_paths(dependencies, previous, inventory) | closure(dependencies, [command[1]]) | closure(previous, [command[1]])
                consumer_units = sorted((u for u in units if u['platform'] == platform and u['lane'] == lane and u['key'] in BROWSER_TESTS), key=unit_id)
                consumers = [u['key'] for u in consumer_units]
                if platform == 'linux' and lane == 'upgrade':
                    targets = consumers
                elif platform == 'linux' and lane == 'browser' and len(_linux_browser_shards(consumer_units)) > 1:
                    targets = [f'shard-{idx}' for idx in range(1, len(_linux_browser_shards(consumer_units)) + 1)]
                else:
                    targets = [None]
                for consumer in targets:
                    key = 'prepare:browser:' + lane + (':' + consumer.removesuffix('.test.ts') if consumer and len(targets) > 1 else '')
                    add(key, platform, command, paths)
                    units[-1]['lane'] = lane
                    if consumer:
                        units[-1]['prepares'] = consumer
    if side_upgrades:
        units = [u for u in units if u['lane'] in ('build', 'publication', 'upgrade')]
    if l2_delivery:
        delta = set(files)
        build = next(u for u in units if u['lane'] == 'build')
        if not L2_DELIVERY_TESTS <= {u['key'] for u in units if u['platform'] == 'linux'}:
            raise ValueError('Required L2 delivery tests are missing from their Linux execution plan')
        chosen = [u for u in units if u['key'] in L2_DELIVERY_TESTS and (full or not delta.isdisjoint(u['inputs'])
                  or u['key'] in selected['tests']['linux'] or 'build' in u['consumes'] and not delta.isdisjoint(build['inputs']))]
        units = [build, *chosen] if any('build' in u['consumes'] for u in chosen) else chosen
    units.sort(key=lambda u: (LANES.index(u['lane']), not u['public'], not u['key'].startswith(('check:', 'prepare:')), u['platform'], u['key']))
    identity = {'repository': repository, 'pr': pr, 'head': head, 'base': base,
                'run': os.getenv('GITHUB_RUN_ID', 'local'),
                'attempt': int(os.getenv('GITHUB_RUN_ATTEMPT', '1')),
                'validation': validation_digest(requirements)}
    if candidate:
        identity.update(head=candidate['head'], candidate=candidate['commit'], tree=candidate['tree'], executor=executor)
    result = {'schema': SCHEMA, 'protocol': CI_PROTOCOL, 'fingerprintVersion': FINGERPRINT_VERSION,
              'identity': identity, 'mode': mode, 'runnerPool': runner_pool, 'full': full,
              'changeKind': change_kind, 'versionOnly': versions_only,
              'controlCapacity': control_capacity, 'gateScope': ('main-prepublication' if main_prepublication else 'main-delivery' if l2_delivery else 'advisory-client-upgrades' if side_upgrades else 'pr' if pr_gate else 'full'),
              'deferredSideValidationTests': deferred_side,
              'deferredDeliveryTests': deferred_delivery,
              'quarantinedTests': [{'file': name, 'lanes': sorted(entry['lanes']),
                                    'owner': entry['owner'], 'reason': entry['reason'],
                                    'expires': entry['expires']}
                                   for name, entry in sorted(quarantine.items())],
              'excludedPlatforms': sorted(excluded_platforms), 'files': files,
              'units': units, 'reasons': _selection_reasons(selected['reasons'], units), 'requirements': requirements,
              'behavioralGaps': selected.get('behavioralGaps', []),
              'typeInputs': selected.get('typeInputs', []),
              'configuration': selected['configuration'],
              'changeFacts': collect_change_facts(root, base, head if committed else None, files),
              'testChanges': {kind: [p for p in files if p.endswith('.test.ts') and
                               ('deleted' if not (root / p).exists() else 'modified' if p in previous else 'added') == kind]
                              for kind in ('added', 'modified', 'deleted')},
              'frameworkChanges': [p for p in files if p.startswith(('framework/', 'operations/', 'observability/', 'console/'))
                                   and '/tests/' not in p],
              'localWorkingTree': not committed,
              'preparationSeconds': time.monotonic() - started}
    if candidate:
        result['candidate'] = candidate
    if main_release_scope is not None:
        release_scope = main_release_scope if isinstance(main_release_scope, str) else ','.join(main_release_scope)
        result['mainReleaseScope'] = release_scope
        result['mainFullReason'] = main_full_reason
        result['mainDeliveryUnits'] = sorted(unit_id(unit) for unit in units if pr_delivery_category(unit['key'])
                                             or unit['key'] == 'check:npm run package' or unit['key'] in PUBLICATION_KEYS)
    result['jobs'] = schedule(result)
    result['selection'] = selection_identity(result)
    result['planId'] = plan_digest(result)
    return result


def inherit(plan, history, ancestor, observed_environment=None):
    if observed_environment is not None:
        environment_identity(observed_environment)
        if observed_environment['os'] != 'Linux' or plan.get('runnerPool') != 'self-hosted':
            raise ValueError('Planner observations require the self-hosted Linux planning environment')
    eligible = []
    for item in history:
        receipt, snapshot = item['receipt'], item.get('snapshot')
        identity = plan['identity']
        main_source = plan.get('mainReuse') is True and (receipt.get('mainExecution') is True or receipt.get('mainOriginal') is True)
        if receipt['repository'] != identity['repository'] or not main_source and receipt['pr'] != identity['pr']:
            raise ValueError('Evidence belongs to another repository or PR')
        candidate_execution = (plan.get('candidate') and receipt.get('candidateExecution') is True
                               and receipt['event'] == 'workflow_dispatch')
        trusted_main = main_source and (receipt['workflow'] == '.github/workflows/main-checks.yml' and receipt['event'] in ('push', 'workflow_dispatch')
                                        or receipt['workflow'] == '.github/workflows/pr.yml' and receipt['event'] == 'workflow_dispatch')
        if not trusted_main and ((receipt['event'] != 'pull_request' and not candidate_execution) or receipt['workflow'] != '.github/workflows/pr.yml'):
            raise ValueError('Untrusted evidence workflow/event')
        if snapshot is not None and snapshot['identity'] != receipt['identity']:
            raise ValueError('Archive identity differs from CI receipt')
        if main_source and receipt.get('mainOriginal') is True or ancestor(receipt['identity']['head'], identity['head']):
            eligible.append(item)
    newest, declaration_rejections, jobless_cancellations = None, [], []
    for candidate in sorted((h for h in eligible if not h['receipt'].get('mainOriginal')), key=lambda h: (h['receipt']['number'], h['receipt']['identity']['attempt']), reverse=True):
        receipt = candidate['receipt']
        cancelled = receipt.get('cancelledWithoutJobsProof')
        if cancelled is not None:
            expected = receipt['identity']
            if (not cancelled_without_jobs_proof(cancelled, expected) or candidate.get('snapshot') is not None
                    or receipt['status'] != 'completed' or receipt.get('conclusion') != 'cancelled'
                    or any(expected[field] != plan['identity'][field] for field in ('head', 'base'))
                    or receipt.get('declarationRejectionProof') is not None):
                raise ValueError('Unverified cancellation cannot bypass the newest evidence barrier')
            jobless_cancellations.append(f"{expected['run']}/{expected['attempt']}")
            continue
        proof = receipt.get('declarationRejectionProof')
        if proof is None:
            newest = candidate
            break
        expected = receipt['identity']
        rejection = proof.get('rejection', {}) if isinstance(proof, dict) else {}
        attempts = proof.get('attempts', []) if isinstance(proof, dict) else []
        if (not isinstance(proof, dict) or set(proof) != {'schema', 'kind', 'identity', 'rejection', 'attempts'}
                or proof['schema'] != 1 or proof['kind'] != 'declaration-rejected-without-execution'
                or proof['identity'] != expected or candidate.get('snapshot') is not None
                or receipt['status'] != 'completed' or receipt.get('conclusion') != 'failure'
                or any(expected[field] != plan['identity'][field] for field in ('head', 'base'))
                or not isinstance(rejection, dict) or rejection.get('schema') != 1
                or rejection.get('kind') != 'declaration-rejected' or rejection.get('identity') != expected
                or rejection.get('protocol') != CI_PROTOCOL or CI_PROTOCOL != 11
                or rejection.get('reasonCode') != 'declaration-invalid'
                or any(not isinstance(rejection.get(field), str) or not re.fullmatch('[0-9a-f]{64}', rejection[field])
                       for field in ('validatorSha256', 'scopeSha256', 'diffSha256', 'bodySha256'))
                or not isinstance(attempts, list)
                or [item['attempt'] for item in attempts] != list(range(1, expected['attempt'] + 1))
                or any(not declaration_jobs_did_not_execute(item['jobs'], item['attempt']) for item in attempts)):
            raise ValueError('Unverified declaration rejection cannot bypass the newest evidence barrier')
        declaration_rejections.append(f"{expected['run']}/{expected['attempt']}")
    environment_replan = bool(observed_environment is not None and newest
        and newest['receipt']['status'] == 'completed'
        and newest['receipt'].get('conclusion') == 'success'
        and newest.get('snapshot') and newest['snapshot'].get('status') == 'passed'
        and newest['snapshot'].get('missingOrFailed') == []
        and set(newest['snapshot'].get('results', {})) == {unit_id(unit) for unit in plan['units']}
        and all(passed_result(value) for value in newest['snapshot']['results'].values()))
    if (plan.get('candidate') or plan.get('mainReuse')) and observed_environment is not None and newest:
        environment_replan = newest['receipt']['status'] == 'completed'
    observed_change = False
    decisions = {}
    for unit in plan['units']:
        key = unit_id(unit)
        decision = {'action': 'execute', 'reason': 'no eligible CI evidence'}
        if newest:
            receipt, snapshot = newest['receipt'], newest.get('snapshot')
            old = snapshot.get('results', {}).get(key) if snapshot else None
            if plan.get('protocol') == CI_PROTOCOL and snapshot is not None and snapshot.get('protocol') != CI_PROTOCOL:
                if 'protocol' in snapshot and (type(snapshot['protocol']) is not int or snapshot['protocol'] not in (3, 4, 5, 6, 7, 8, 9, 10, CI_PROTOCOL)):
                    raise ValueError('Unknown explicit CI evidence protocol')
                decision['reason'] = 'historical protocol is not comparable; current protocol requires execution'
            elif (plan.get('fingerprintVersion') == FINGERPRINT_VERSION and snapshot is not None
                    and snapshot.get('fingerprintVersion') != FINGERPRINT_VERSION):
                decision['reason'] = 'historical fingerprint version is not comparable; current inputs require execution'
            elif not old:
                decision['reason'] = 'newer run has no completed file evidence'
            elif receipt['status'] != 'completed' or receipt.get('conclusion') in ('cancelled', 'timed_out', 'action_required'):
                decision['reason'] = 'newer run is not complete'
            elif old.get('status') != 'passed' or old.get('complete') is not True:
                decision['reason'] = 'newer result is failed, cancelled, filtered or incomplete'
            elif unit['key'] == 'check:npm run package' and not any(h['receipt']['identity'] == old['source'] and h['receipt'].get('buildArtifactAvailable') for h in eligible):
                decision['reason'] = 'verified build artifact is missing or expired'
            elif unit['key'] in PUBLICATION_KEYS and not any(h['receipt']['identity'] == old['source'] and h['receipt'].get('publicationArtifactsAvailable', {}).get(PUBLICATION_KEYS[unit['key']]) for h in eligible):
                decision['reason'] = 'verified publication artifact is missing or expired'
            elif execution_runner_pool(unit['platform'], unit_lane(unit), plan.get('runnerPool', 'self-hosted')) == 'self-hosted' and unit['platform'] in ('linux', 'windows') and old.get('environment', {}).get('selfHostedEnvironment') != SELF_HOSTED_ENVIRONMENT:
                decision['reason'] = 'self-hosted execution environment changed'
            elif (environment_replan and unit['platform'] == 'linux'
                    and not unit_environments_equal(unit,
                        {name: value for name, value in old.get('environment', {}).items()
                         if name != 'dockerImage' or unit['key'] not in CONSUMERS}, observed_environment)):
                decision['reason'] = 'self-hosted execution environment changed'
                observed_change = True
            elif old.get('fingerprint') != unit['fingerprint']:
                decision['reason'] = 'relevant inputs, base or runtime changed'
                if 'inputs' in unit:
                    decision['changes'] = changed_execution_inputs(unit, old)
            elif old['source'].get('repository') != plan['identity']['repository'] or not plan.get('mainReuse') and old['source'].get('pr') != plan['identity']['pr']:
                raise ValueError('Original evidence source belongs to another repository/PR')
            elif not any(h.get('snapshot') and h['receipt']['identity'] == old['source']
                         and h['receipt']['status'] == 'completed'
                         and h['receipt'].get('conclusion') not in ('cancelled', 'timed_out', 'action_required')
                         and h['snapshot'].get('results', {}).get(key, {}).get('execution') == 'executed'
                         and h['snapshot']['results'][key].get('status') == 'passed'
                         and h['snapshot']['results'][key].get('complete') is True
                         and h['snapshot']['results'][key].get('fingerprint') == unit['fingerprint']
                         for h in eligible):
                decision['reason'] = 'original executed result is unavailable or unverified'
            elif not (plan.get('mainReuse') and any(h['receipt'].get('mainOriginal') and h['receipt']['identity'] == old['source'] for h in eligible)) and not ancestor(old['source']['head'], plan['identity']['head']):
                decision['reason'] = 'original source is not an ancestor'
            else:
                decision = {'action': 'inherit', 'reason': 'verified main lineage, original inputs unchanged' if plan.get('mainReuse') else 'same PR, original inputs unchanged', 'result': old}
        if (unit['command'][:2] == ['docker', 'pull']
                and decision['reason'] != 'self-hosted execution environment changed'):
            decision = {'action': 'execute', 'reason': 'resolve current container input digest'}
        if plan['mode'] == 'shadow':
            decision = {'action': 'execute', 'reason': 'same-execution legacy comparison; inheritance disabled'}
        if declaration_rejections:
            decision['reason'] += '; file evidence retained across verified declaration-only rejection(s) with no execution: ' + ', '.join(declaration_rejections)
        if jobless_cancellations:
            decision['reason'] += '; API-verified cancelled run(s) had no jobs: ' + ', '.join(jobless_cancellations)
        decisions[key] = decision
    return metadata_revalidation(plan, newest, complete_decisions(plan, decisions, observed_change), observed_change=observed_change)


def l2_build_artifacts_bound(package, decision):
    if not (isinstance(package, dict) and package.get('action') == 'inherit' and package.get('mainBuildReuse') is True):
        return False
    build_result = package.get('result')
    l2_result = decision.get('result') if isinstance(decision, dict) else None
    if not isinstance(build_result, dict) or not isinstance(l2_result, dict):
        return False
    build_artifacts = build_result.get('artifacts')
    l2_artifacts = l2_result.get('artifacts')
    build_digest = build_result.get('deliveryArtifactDigest')
    l2_digest = l2_result.get('deliveryArtifactDigest')
    return (isinstance(build_artifacts, dict) and set(build_artifacts) == set(ARTIFACT_FILES)
            and all(isinstance(value, str) and bool(re.fullmatch(r'[a-f0-9]{64}', value))
                    for value in build_artifacts.values())
            and build_artifacts == l2_artifacts
            and isinstance(build_digest, str) and bool(re.fullmatch(r'[a-f0-9]{64}', build_digest))
            and build_digest == l2_digest)


def complete_decisions(plan, decisions, observed_change=False):
    package = decisions.get('linux:check:npm run package')
    for publication in PUBLICATIONS.values():
        producer = 'linux:' + publication['key']
        if producer in decisions and package and package['action'] == 'execute':
            decisions[producer] = {'action': 'execute', 'reason': 'publish the current component artifacts for its declared consumers'}
    if observed_change:
        changed_producers = {name for name, key in (('build', 'linux:check:npm run package'),
                             *((name, 'linux:' + value['key']) for name, value in PUBLICATIONS.items()))
                             if decisions.get(key, {}).get('action') == 'execute'}
        for unit in plan['units']:
            if changed_producers.intersection(unit.get('consumes', [])):
                decisions[unit_id(unit)] = {'action': 'execute',
                    'reason': 'verify current producer outputs after observed planning environment changed'}
    changed_producers = {name for name, key in (('build', 'linux:check:npm run package'),
                         *((name, 'linux:' + value['key']) for name, value in PUBLICATIONS.items()))
                         if decisions.get(key, {}).get('action') == 'execute'}
    for unit in plan['units']:
        decision = decisions[unit_id(unit)]
        consumes = unit.get('consumes', [])
        if decision['action'] == 'inherit' and (
            changed_producers.intersection(consumes)
            or (decision.get('l2Delivery') is True and 'build' in consumes
                and not l2_build_artifacts_bound(package, decision))
        ):
            decision['verifyArtifacts'] = True
    for unit in plan['units']:
        if unit['key'].startswith('prepare:browser:'):
            prepares = unit.get('prepares')
            if isinstance(prepares, str) and prepares.startswith('shard-'):
                planned_jobs = plan.get('jobs') or schedule(plan)
                owner = next((job for job in planned_jobs if unit_id(unit) in job['units']), None)
                owner_units = set(owner['units']) if owner else set()
                consumers = [u for u in plan['units'] if u['platform'] == unit['platform'] and u.get('lane') == unit.get('lane')
                             and u['key'] in BROWSER_TESTS and unit_id(u) in owner_units]
            else:
                consumers = [u for u in plan['units'] if u['platform'] == unit['platform'] and u.get('lane') == unit.get('lane') and u['key'] in BROWSER_TESTS
                             and (not prepares or u['key'] == prepares)]
            if any(requires_worker(decisions[unit_id(u)]) for u in consumers):
                decisions[unit_id(unit)] = {'action': 'execute', 'reason': 'prepare the browser on the current runner for required execution'}
    return decisions


def requires_worker(decision):
    return decision['action'] == 'execute' or decision.get('verifyArtifacts') is True


def container_plan(raw_payload):
    from engineering.testing.container_inputs import validate_plan
    payload = {key: decode_inputs(value) for key, value in raw_payload.items()}
    return {'changed': validate_plan(payload['plan'], payload['decisions'], payload.get('results'))}
