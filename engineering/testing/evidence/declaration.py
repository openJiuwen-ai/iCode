# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import hashlib
import json
import os
import re
import stat
from collections import Counter
from pathlib import Path

from engineering.testing.test_scope import (
    PUBLIC_CHECKS,
    VERSIONS_PATH,
    documentation,
    git,
    pr_delivery_category,
    registered_platform_scopes,
)

from .identity import (
    CI_PROTOCOL,
    FINGERPRINT_VERSION,
    PLATFORMS,
    execution_digest,
    plan_digest,
    qualification_unit,
    read_json,
    selection_identity,
    unit_id,
    validation_digest,
    write_json,
)


class DeclarationError(ValueError):
    pass


_LINKED_TASKS_HEADING = re.compile(r'^##[ \t]+关联任务[ \t]*$', re.MULTILINE)
_NEXT_H2_HEADING = re.compile(r'^##[ \t]+', re.MULTILINE)
_HTML_COMMENT = re.compile(r'<!--.*?-->', re.DOTALL)
_NON_TASK_URL_PREFIX = re.compile(r'(?:^|/)(?:projects|teams|nodes|orgs|users)/$', re.IGNORECASE)
_TEAMS_TASK_TOKEN = re.compile(
    r'(?<![A-Za-z0-9_-])'
    r'(?:task-[0-9a-fA-F]{32}'
    r'|T-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
    r'|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})'
    r'(?![A-Za-z0-9_-])'
)
MAX_LINKED_TEAMS_TASKS = 50


def _normalized_body(body):
    return body.replace('\r\n', '\n').replace('\r', '\n')


def is_version_refresh_only(files):
    if files is None:
        return False
    normalized = [path for path in files if isinstance(path, str) and path]
    return normalized == [VERSIONS_PATH]


def linked_teams_tasks_from_body(body):
    if not isinstance(body, str) or not body:
        return []
    body = _normalized_body(body)
    match = _LINKED_TASKS_HEADING.search(body)
    if not match:
        return []
    tail = body[match.end():]
    next_heading = _NEXT_H2_HEADING.search(tail)
    section = tail[:next_heading.start()] if next_heading else tail
    cleaned = _HTML_COMMENT.sub('', section)
    tasks = []
    seen = set()
    for token_match in _TEAMS_TASK_TOKEN.finditer(cleaned):
        token = token_match.group(0)
        if not token.startswith(('task-', 'T-')):
            prefix = cleaned[max(0, token_match.start() - 16):token_match.start()]
            if _NON_TASK_URL_PREFIX.search(prefix):
                continue
        key = token.lower()
        if key not in seen:
            seen.add(key)
            tasks.append(token)
    return tasks


def validate_linked_teams_tasks(body, files=None):
    tasks = linked_teams_tasks_from_body(body)
    if len(tasks) > MAX_LINKED_TEAMS_TASKS:
        raise DeclarationError(f'PR 关联的 Teams 任务数量不能超过 {MAX_LINKED_TEAMS_TASKS} 个')
    if is_version_refresh_only(files):
        return tasks
    if not tasks:
        raise DeclarationError(
            'PR 必须在「## 关联任务」中关联至少一个有效的 Teams 任务'
            '（支持任务 ID `task-...`/UUID 或显示编号 `T-...`）'
        )
    return tasks


def requirements_from_body(body):
    if isinstance(body, str):
        body = _normalized_body(body)
    blocks = re.findall(r'```ci-validation\s*\n(.*?)\n```', body, re.S)
    if len(blocks) > 1:
        raise DeclarationError('Only one ci-validation block is supported')
    if not blocks:
        if '```ci-validation' in body:
            raise DeclarationError('Malformed ci-validation fenced block')
        return []
    if len(blocks[0]) > 16_384:
        raise DeclarationError('PR validation explanation exceeds 16KiB')
    try:
        requirements = json.loads(blocks[0])
    except ValueError as error:
        raise DeclarationError('Malformed ci-validation JSON: ' + str(error)) from error
    except RecursionError as error:
        raise DeclarationError('ci-validation JSON exceeds the parser nesting limit') from error
    if not isinstance(requirements, list) or len(requirements) > 50:
        raise DeclarationError('PR validation must be a bounded list')
    for item in requirements:
        if not isinstance(item, dict) or not {'requirement', 'how', 'asserts', 'tests'} <= set(item) or set(item) - {'requirement', 'how', 'asserts', 'tests', 'checks'}:
            raise DeclarationError('Validation requires requirement/how/asserts/tests')
        if any(not isinstance(item[key], str) or not item[key].strip() for key in ('requirement', 'how', 'asserts')):
            raise DeclarationError('Validation explanation must be nonempty text')
        if not isinstance(item['tests'], list) or not (item['tests'] or item.get('checks')):
            raise DeclarationError('Validation requires test references')
        allowed_checks = [*PUBLIC_CHECKS, 'python3 engineering/tests/unit/testing/test_ci_evidence.py',
                          'python3 engineering/ci/check_workflows.py',
                          'python3 engineering/tests/unit/ci/test_workflows.py',
                          'python3 engineering/tests/unit/ci/test_ci_storage.py',
                          'python3 engineering/tests/unit/ci/test_codex_review.py',
                          'python3 engineering/tests/unit/ci/test_icode_review.py',
                          'python3 engineering/tests/unit/ci/test_main_autofix.py',
                          'python3 engineering/tests/unit/ci/test_main_status.py',
                          'python3 engineering/tests/unit/testing/test_ci_protocol_schema.py',
                          'python3 engineering/tests/unit/ci/test_linux_resource.py',
                          'python3 engineering/tests/unit/ci/test_postgres_container.py',
                          'python3 engineering/tests/unit/ci/test_pr_validation_check.py', 'npm run typecheck', 'npm run package']
        if not isinstance(item.get('checks', []), list) or any(c not in allowed_checks for c in item.get('checks', [])):
            raise DeclarationError('PR explanation references an unknown check')
        for ref in item['tests']:
            if not isinstance(ref, dict) or set(ref) != {'file', 'platform', 'name'} or not isinstance(ref['platform'], str) or ref['platform'] not in PLATFORMS or not isinstance(ref['name'], str) or not ref['name'].strip():
                raise DeclarationError('Invalid scenario reference')
            if not isinstance(ref['file'], str) or not re.fullmatch(r'(?:business|framework|operations|observability|engineering|console)/tests/(?:unit|integration|system)/[a-zA-Z0-9_./-]+\.test\.ts', ref['file']) or '..' in ref['file'].split('/'):
                raise DeclarationError('Invalid test path')
    return requirements


def validate_pr_gate_requirements(requirements):
    for item in requirements:
        if 'npm run package' in item.get('checks', []):
            raise DeclarationError('Packaging is outside the PR gate; use a manual delivery plan')
        for ref in item['tests']:
            if pr_delivery_category(ref['file']):
                raise DeclarationError('Delivery test is outside the PR gate; use targeted-test.yml or release acceptance: ' + ref['file'])


def validate_pr_description(root, body, code, files=None):
    requirements = requirements_from_body(body)
    validate_pr_gate_requirements(requirements)
    validate_linked_teams_tasks(body, files=files)
    targets = read_json(root / 'engineering/testing/test-targets.json') if requirements else {}
    platform_names = {'win32': 'windows', 'darwin': 'macos', 'linux': 'linux'}
    platform_scopes = registered_platform_scopes(root) if requirements else {}
    for item in requirements:
        seen = set()
        for ref in item['tests']:
            file = root / ref['file']
            try:
                mode = file.stat().st_mode
            except (FileNotFoundError, NotADirectoryError) as error:
                raise DeclarationError('PR explanation references a missing test: ' + ref['file']) from error
            if not stat.S_ISREG(mode) or not file.resolve().is_relative_to(root.resolve()):
                raise DeclarationError('PR explanation references a nonregular or external test: ' + ref['file'])
            key = (ref['file'], ref['platform'], ref['name'])
            if key in seen:
                raise DeclarationError('Duplicate scenario reference: ' + ref['name'])
            seen.add(key)
            target = targets.get(ref['file'])
            if target and ref['platform'] not in (platform_scopes.get(ref['file'])
                    or {platform_names[target['platform']]}):
                raise DeclarationError('PR explanation references the wrong platform: ' + ref['file'])
    return requirements


def declaration_rejection_context(root, base, head):
    paths = ('engineering/testing/ci_evidence.py', 'engineering/testing/test_scope.py')
    hashes = []
    for path in paths:
        entry = git(root, 'ls-tree', head, '--', path).strip().split()
        if len(entry) != 4 or entry[0] not in ('100644', '100755') or entry[1] != 'blob' or entry[3] != path:
            raise ValueError('Declaration validator must be a regular committed source: ' + path)
        hashes.append(hashlib.sha256(git(root, 'show', head + ':' + path, text=False)).hexdigest())
    diff = git(root, 'diff', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv',
               '--no-renames', base + '...' + head, text=False)
    return {'protocol': CI_PROTOCOL, 'validatorSha256': hashes[0], 'scopeSha256': hashes[1],
            'diffSha256': hashlib.sha256(diff).hexdigest()}


def record_declaration_rejection(root, base, event, path, error):
    pr = event['pull_request']
    head = git(root, 'rev-parse', 'HEAD').strip()
    base = git(root, 'rev-parse', base).strip()
    if pr['head']['sha'] != head or pr['base']['sha'] != base:
        raise ValueError('Declaration rejection candidate differs from the trigger')
    context = declaration_rejection_context(root, base, head)
    from engineering.testing import ci_evidence, test_scope
    for key, source in (('validatorSha256', Path(ci_evidence.__file__)), ('scopeSha256', Path(test_scope.__file__))):
        if hashlib.sha256(source.read_bytes()).hexdigest() != context[key]:
            raise ValueError('Declaration validator source differs from the committed candidate')
    repository, run, attempt = (os.environ[key] for key in ('GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'))
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repository) or not re.fullmatch('[1-9][0-9]*', run) or not re.fullmatch('[1-9][0-9]*', attempt):
        raise ValueError('Invalid declaration rejection run identity')
    if type(pr['number']) is not int or pr['number'] <= 0:
        raise ValueError('Invalid declaration rejection PR identity')
    write_json(path, {'schema': 1, 'kind': 'declaration-rejected', 'reasonCode': 'declaration-invalid',
        'identity': {'repository': repository, 'pr': pr['number'], 'head': head, 'base': base,
                     'run': run, 'attempt': int(attempt)}, **context,
        'bodySha256': hashlib.sha256((pr.get('body') or '').encode()).hexdigest(), 'error': str(error)[:512]})
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write('declaration_rejected=true\n')


def validate_current_pr(root, payload):
    try:
        requirements = validate_pr_description(root, payload['body'],
                                               any(not documentation(path) for path in payload['files']),
                                               files=payload['files'])
        current = validation_digest(requirements)
        if payload['expected'] != validation_digest(payload['requirements']):
            raise ValueError('Frozen PR validation identity does not match its declaration')
        if current != payload['expected']:
            raise ValueError('Superseded PR validation declaration; a new validation run is required')
        return {'status': 'passed', 'validation': current}
    except ValueError as error:
        return {'status': 'failed', 'reason': str(error)}


def metadata_revalidation(plan, newest, decisions, observed_change=False):
    if plan.get('candidate'):
        return decisions
    if observed_change:
        return decisions
    trigger = plan.get('trigger', {})
    if (trigger != {'event': 'pull_request', 'action': 'edited'} or plan['identity']['attempt'] != 1
            or plan['mode'] != 'inherit' or not newest):
        return decisions
    receipt, snapshot = newest['receipt'], newest.get('snapshot')
    source = receipt['identity']
    if any(source.get(field) != plan['identity'][field] for field in ('head', 'base')):
        return decisions
    incompatible = receipt.get('protocolInapplicable')
    if incompatible is not None:
        if (not isinstance(incompatible, dict)
                or set(incompatible) != {'kind', 'sourceProtocol', 'currentProtocol', 'reason'}
                or type(incompatible['sourceProtocol']) is not int or incompatible['sourceProtocol'] not in (3, 4, 5, 6, 7, 8, 9, 10)
                or incompatible['kind'] != 'protocol-inapplicable' or incompatible['currentProtocol'] != CI_PROTOCOL
                or incompatible['reason'] != 're-plan; old rejection cannot bypass the latest evidence barrier'):
            raise ValueError('Unknown protocol disposition cannot authorize a fresh plan')
        return decisions
    if snapshot is None and receipt.get('plannedSelection') is not None and receipt['plannedSelection'] != selection_identity(plan):
        return decisions
    if snapshot is not None and snapshot.get('protocol') != CI_PROTOCOL:
        return decisions
    if (plan.get('fingerprintVersion') == FINGERPRINT_VERSION and snapshot is not None
            and snapshot.get('fingerprintVersion') != FINGERPRINT_VERSION):
        return decisions
    if snapshot is not None:
        requirements = snapshot.get('validationRequirements')
        if not isinstance(requirements, list) or validation_digest(requirements) != source.get('validation'):
            raise ValueError('Historical declaration differs from its frozen identity')
        if execution_digest(requirements) != execution_digest(plan['requirements']):
            return decisions
    if snapshot is not None and snapshot.get('selection') != selection_identity(plan):
        return decisions
    if plan.get('runnerPool') != 'self-hosted':
        raise ValueError('Equivalent edited revalidation requires the qualified self-hosted PR pool')
    expected_units = {unit_id(u) for u in plan['units']}
    if snapshot is not None and set(snapshot.get('results', {})) - expected_units:
        raise ValueError('Historical result contains an unplanned unit')
    forwarded_wait = bool(snapshot and snapshot.get('revalidation', {}).get('awaitingSource') is True
                          and snapshot['revalidation'].get('blocked') is False)
    incomplete_set = snapshot is not None and set(snapshot.get('results', {})) != expected_units
    if snapshot is not None and any(value['reason'] in (
            'self-hosted execution environment changed', 'relevant inputs, base or runtime changed')
            for value in decisions.values()):
        return decisions
    metadata = {'schema': 1, 'kind': 'metadata-revalidation', 'protocol': CI_PROTOCOL,
                'identity': plan['identity'], 'source': source, 'sourceNumber': receipt['number'],
                'selection': selection_identity(plan), 'sourceStatus': receipt['status'],
                'sourceConclusion': receipt.get('conclusion'),
                'awaitingSource': receipt['status'] != 'completed' or forwarded_wait,
                'blocked': (snapshot is None and (receipt['status'] == 'completed' or receipt.get('plannedSelection') is None)
                            or incomplete_set and not forwarded_wait
                            or bool(snapshot and snapshot.get('revalidation', {}).get('blocked'))),
                'missingOrFailed': snapshot.get('missingOrFailed', []) if snapshot else ['latest run has no final evidence']}
    output = {}
    for unit in plan['units']:
        key = unit_id(unit)
        old = snapshot.get('results', {}).get(key) if snapshot else None
        if (unit['command'][:2] == ['docker', 'pull'] and (old is not None
                or snapshot is None and receipt['status'] != 'completed' and receipt.get('plannedSelection') == metadata['selection'])):
            if not qualification_unit(unit):
                raise ValueError('Unknown metadata input qualification')
            unit['lane'] = 'qualification'
            output[key] = {**decisions[key], 'previous': old}
        elif decisions[key]['action'] == 'inherit':
            output[key] = decisions[key]
        else:
            output[key] = {'action': 'retain', 'reason': 'equivalent edit preserves the latest result without execution',
                           'result': old}
            if old is not None and old.get('status') == 'passed':
                metadata['blocked'] = True
    output['__revalidation'] = metadata
    from .planner import schedule
    plan['jobs'] = schedule(plan)
    plan['planId'] = plan_digest(plan)
    return output


def declaration_jobs_did_not_execute(jobs, attempt):
    expected = Counter({'plan': 1, 'PR validation result': 1, 'build': 1, 'publication': 1, 'product-publication': 1,
                        'linux / qualification': 1, 'linux / container': 1,
                        '${{ matrix.platform }} / ${{ matrix.group }}': 4})
    if Counter(job['name'] for job in jobs) != expected:
        return False
    for job in jobs:
        if job['status'] != 'completed' or not isinstance(job['steps'], list):
            return False
        if job['name'] == 'PR validation result':
            if job['conclusion'] not in ('failure', 'skipped'):
                return False
            continue
        if job['name'] != 'plan':
            if job['conclusion'] != 'skipped' or job['steps']:
                return False
            continue
        if job['run_attempt'] != attempt or job['conclusion'] != 'failure':
            return False
        steps = job['steps']
        if any(step['status'] != 'completed' for step in steps):
            return False
        names = [step['name'] for step in steps]
        required_success = ['Set up job', 'Run actions/checkout@v6',
                            'Verify workflow and executor protocol before dispatch',
                            'Load base validator from the workflow revision', 'Verify authoritative PR base before dispatch',
                            'Check complete diff whitespace before dispatch',
                            'Verify qualified self-hosted environment', 'Archive rejected PR declaration',
                            'Post Load base validator from the workflow revision', 'Post Run actions/checkout@v6', 'Complete job']
        required_skipped = ['Classify complete PR', 'Run npm ci --no-audit',
                            'Plan and resolve verified evidence', 'Run ./.github/actions/ci-storage']
        if (Counter(names) != Counter([*required_success, *required_skipped, 'Validate PR scenario declaration before tests'])
                or [step['name'] for step in steps if step['conclusion'] == 'failure'] != ['Validate PR scenario declaration before tests']):
            return False
        if any(steps[names.index(name)]['conclusion'] != 'success' for name in required_success):
            return False
        if any(steps[names.index(name)]['conclusion'] != 'skipped' for name in required_skipped):
            return False
        before = required_success[:7]
        if any(names.index(name) >= names.index('Validate PR scenario declaration before tests') for name in before):
            return False
        if names.index('Archive rejected PR declaration') <= names.index('Validate PR scenario declaration before tests'):
            return False
    return True


def cancelled_without_jobs_proof(proof, identity):
    if (not isinstance(proof, dict) or set(proof) != {'schema', 'kind', 'identity', 'attempts'}
            or type(proof['schema']) is not int or proof['schema'] != 1 or proof['kind'] != 'cancelled-without-jobs'
            or proof['identity'] != identity or type(identity.get('attempt')) is not int
            or not 1 <= identity['attempt'] <= 10 or not isinstance(proof['attempts'], list)
            or len(proof['attempts']) != identity['attempt']):
        return False
    for attempt, item in enumerate(proof['attempts'], 1):
        if (not isinstance(item, dict) or set(item) != {'attempt', 'status', 'conclusion', 'jobs'}
                or type(item['attempt']) is not int or item['attempt'] != attempt
                or item['status'] != 'completed' or item['conclusion'] != 'cancelled'
                or item['jobs'] != []):
            return False
    return True
