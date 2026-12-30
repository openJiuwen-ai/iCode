# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from engineering.testing.test_scope import (
    changed_files,
    classify_changes,
    documentation,
    git,
)

from .declaration import (
    DeclarationError,
    linked_teams_tasks_from_body,
    record_declaration_rejection,
    validate_current_pr,
    validate_pr_description,
)
from .executor import execute
from .identity import (
    CI_PROTOCOL,
    FINGERPRINT_VERSION,
    LANES,
    PLATFORMS,
    PUBLICATIONS,
    SCHEMA,
    decode_inputs,
    environment_identity,
    environments_equal,
    input_state,
    plan_digest,
    read_json,
    require_fingerprint_version,
    selection_identity,
    unit_id,
    write_json,
)
from .planner import container_plan, make_plan, read_main_release_scope


def gate(plan, snapshots):
    results = {}
    planned = {unit_id(u): u for u in plan['units']}
    if len(planned) != len(plan['units']): raise ValueError('Duplicate necessary unit')
    for snapshot in snapshots:
        if snapshot['identity'] != plan['identity'] or snapshot['planId'] != plan['planId']:
            raise ValueError('Stale or mismatched platform summary')
        job = None
        if snapshot.get('jobId') is not None:
            jobs = [j for j in plan['jobs'] if j['id'] == snapshot['jobId']
                    and j['platform'] == snapshot['platform'] and j['lane'] == snapshot['lane']]
            if len(jobs) != 1:
                raise ValueError('Wrong execution job')
            job = jobs[0]
        elif any(j['platform'] == snapshot.get('platform') and j['group'] != j['lane']
                 and snapshot.get('lane', 'all') in ('all', j['lane']) for j in plan.get('jobs', [])):
            raise ValueError('Sharded summary requires an execution job')
        for key, result in snapshot['results'].items():
            if job is not None and key not in job['units']:
                raise ValueError('Wrong execution job result')
            if snapshot.get('platform') and not key.startswith(snapshot['platform'] + ':'):
                raise ValueError('Wrong platform result')
            if key in planned and snapshot.get('lane', 'all') != 'all' and snapshot['lane'] != planned[key]['lane']:
                raise ValueError('Wrong execution lane')
            if key in results:
                raise ValueError(f'Duplicate unit result: {key}')
            results[key] = result
    failures = []
    for unit in plan['units']:
        key = unit_id(unit)
        result = results.get(key)
        if result and 'build' in unit.get('consumes', []):
            build = results.get('linux:check:npm run package')
            if not build or result.get('artifacts') != build.get('artifacts') or not result.get('artifacts'):
                failures.append(key + ': build bytes mismatch')
            elif result.get('execution') == 'executed' and result.get('artifactSource') != build.get('source'):
                failures.append(key + ': build source mismatch')
        for producer, specification in PUBLICATIONS.items():
            if result and producer in unit.get('consumes', []):
                publication = results.get('linux:' + specification['key'])
                if (not publication or not isinstance(result.get('publication'), dict)
                        or result['publication'].get('producer') != producer
                        or result['publication'] != publication.get('publication')):
                    failures.append(key + ': publication bytes mismatch')
        if result and 'inputs' in unit and result.get('inputState') != input_state(unit):
            failures.append(key + ': execution input manifest mismatch')
        if not result or result['status'] != 'passed' or result['complete'] is not True or result['fingerprint'] != unit['fingerprint'] or result.get('filtered') or any(s.get('status') != 'passed' for s in result.get('scenarios', [])):
            failures.append(key)
    if set(results) - {unit_id(u) for u in plan['units']}:
        raise ValueError('Unplanned results in summary')
    return {'schema': SCHEMA, 'protocol': CI_PROTOCOL, 'fingerprintVersion': FINGERPRINT_VERSION,
            'identity': plan['identity'], 'planId': plan['planId'],
            'status': 'failed' if failures else 'passed', 'missingOrFailed': failures, 'results': results}


def main():
    parser = argparse.ArgumentParser(description='One PR plan, file/platform evidence and fail-closed final gate (JSON only).')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('selection-identity')
    sub.add_parser('environment-identity')
    sub.add_parser('environments-equal')
    sub.add_parser('container-plan')
    p = sub.add_parser('validate-current')
    p.add_argument('--root', required=True)
    p = sub.add_parser('validate-pr')
    p.add_argument('--base', required=True)
    p.add_argument('--event', required=True)
    p.add_argument('--receipt', help='CI-only structured declaration rejection receipt')
    p = sub.add_parser('plan')
    p.add_argument('--base', required=True)
    p.add_argument('--pr', required=True, type=int)
    p.add_argument('--repository', required=True)
    p.add_argument('--mode', choices=('shadow', 'inherit'), default='shadow')
    p.add_argument('--runner-pool', choices=('self-hosted', 'hosted'), default='self-hosted')
    p.add_argument('--full', action='store_true')
    p.add_argument('--pr-gate', action='store_const', const=True, default=None,
                   help='Restrict a manual validation to the PR gate scope')
    p.add_argument('--main-prepublication', action='store_true', help='Move only the unified Linux upgrade matrix to the advisory side workflow')
    p.add_argument('--main-release-kind', choices=('versions', 'candidate'), help='Select the fixed MAIN publication inputs')
    p.add_argument('--main-full-reason', choices=('requested', 'no-baseline'))
    p.add_argument('--side-upgrades', action='store_true', help='Only isolated client upgrade fixture regressions and their producers')
    p.add_argument('--control-capacity', action='store_true')
    p.add_argument('--exclude-platform', action='append', choices=('macos',), default=[])
    p.add_argument('--local', action='store_true')
    p.add_argument('--output', required=True)
    p = sub.add_parser('execute')
    p.add_argument('--plan', required=True)
    p.add_argument('--decisions', required=True)
    p.add_argument('--platform', choices=PLATFORMS, required=True)
    p.add_argument('--lane', choices=('all', *LANES), default='all')
    p.add_argument('--job', help='Exact frozen plan job ID; required for sharded lanes')
    p.add_argument('--workers', type=int, default=None, help='Concurrent unit workers inside a Linux functional job')
    p.add_argument('--output', required=True)
    p = sub.add_parser('gate')
    p.add_argument('--plan', required=True)
    p.add_argument('--output', required=True)
    p.add_argument('snapshots', nargs='*')
    args = parser.parse_args()
    if args.command == 'container-plan':
        print(json.dumps(container_plan(json.load(sys.stdin))))
        return
    if args.command == 'environments-equal':
        pair = json.load(sys.stdin)
        if not isinstance(pair, dict) or set(pair) != {'before', 'after'}:
            raise ValueError('Environment comparison requires before and after')
        print(json.dumps({'equal': environments_equal(pair['before'], pair['after'])}))
        return
    if args.command == 'environment-identity':
        print(json.dumps(environment_identity(json.load(sys.stdin))))
        return
    if args.command == 'selection-identity':
        plan = decode_inputs(json.load(sys.stdin))
        require_fingerprint_version(plan)
        plan_digest(plan)
        print(selection_identity(plan))
        return
    if args.command == 'validate-current':
        result = validate_current_pr(Path(args.root), json.load(sys.stdin))
        print(json.dumps(result))
        raise SystemExit(result['status'] != 'passed')
    root = Path(git(Path.cwd(), 'rev-parse', '--show-toplevel').strip())
    if args.command == 'validate-pr':
        event = read_json(args.event)
        if not isinstance(event.get('pull_request'), dict):
            raise ValueError('validate-pr requires a pull_request event')
        subprocess.run(['git', '-C', str(root), 'diff', '--check', args.base + '...HEAD'], check=True)
        files = changed_files(root, args.base, True)
        classify_changes(root, files, args.base, require_standalone_application_versions=True)
        try:
            body = event['pull_request'].get('body') or ''
            requirements = validate_pr_description(root, body,
                                                   any(not documentation(p) for p in files),
                                                   files=files)
        except DeclarationError as error:
            print(str(error), file=sys.stderr)
            if args.receipt:
                record_declaration_rejection(root, args.base, event, args.receipt, error)
            raise SystemExit(1)
        print(json.dumps({'status': 'passed', 'requirements': len(requirements),
                          'linkedTasks': linked_teams_tasks_from_body(body)}))
    elif args.command == 'plan':
        event_path = os.getenv('ICODE_PR_EVENT_PATH') or os.getenv('GITHUB_EVENT_PATH')
        event = read_json(event_path) if event_path else {}
        body = event.get('pull_request', {}).get('body') or ''
        publication_scope = None
        if args.main_release_kind == 'candidate':
            publication_scope = 'smoke'
        elif args.main_release_kind == 'versions':
            publication_scope = read_main_release_scope(root, git(root, 'rev-parse', 'HEAD').strip())
        result = make_plan(root, args.base, args.pr, args.repository, args.mode, not args.local, body, args.runner_pool,
                           args.full, args.exclude_platform, args.control_capacity,
                           candidate=event.get('candidate'), executor=event.get('executor'), pr_gate=args.pr_gate,
                           main_prepublication=args.main_prepublication, side_upgrades=args.side_upgrades,
                           main_release_scope=publication_scope, main_full_reason=args.main_full_reason)
        result['trigger'] = {'event': 'pull_request' if event.get('candidate') else os.getenv('GITHUB_EVENT_NAME'),
                             'action': event.get('action')}
        result['planId'] = plan_digest(result)
        write_json(args.output, result)
    elif args.command == 'execute':
        plan = read_json(args.plan)
        require_fingerprint_version(plan)
        plan_digest(plan)
        raise SystemExit(execute(root, plan, read_json(args.decisions), args.platform, args.output, args.lane, args.job, args.workers))
    else:
        plan = read_json(args.plan)
        require_fingerprint_version(plan)
        plan_digest(plan)
        snapshots = [read_json(path) for path in args.snapshots]
        for snapshot in snapshots:
            require_fingerprint_version(snapshot)
        result = gate(plan, snapshots)
        write_json(args.output, result)
        raise SystemExit(result['status'] != 'passed')
