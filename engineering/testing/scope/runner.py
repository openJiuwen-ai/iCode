# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

from .planner import classify_changes
from .rules import changed_files, git


def verify_regressions(root, necessary, tests):
    result = []
    for test in dict.fromkeys(tests):
        path = Path(test)
        if (path.is_absolute() or '..' in path.parts or not test.endswith('.test.ts')
                or not (root / path).is_file()):
            raise ValueError(f'Invalid required regression: {test}')
        units = [unit for unit in necessary['units'] if unit['key'] == test]
        if not units:
            raise ValueError(f'Required regression is not selected: {test}')
        if any(any(arg.startswith(('--test-name-pattern', '--test-skip-pattern', '--test-only'))
                       for arg in unit['command']) for unit in units):
            raise ValueError(f'Required regression is filtered: {test}')
        result.append(dict(test=test, platforms=sorted({unit['platform'] for unit in units}),
                           selected=True, executionVerified=False))
    return result


def run_checks(root, result):
    for check in result['execution']['checks']:
        subprocess.run(shlex.split(check), cwd=root, check=True,
                       env={**os.environ, 'ICODE_TEST_BASE_SHA': result['necessary']['identity']['base']})


def main():
    parser = argparse.ArgumentParser(description='Select checks and tests from the complete PR diff. Unknown executable changes fail.')
    parser.add_argument('--base', required=True)
    parser.add_argument('--committed', action='store_true')
    parser.add_argument('--mode', choices=('shadow', 'precise'),
                        default=os.getenv('TEST_SCOPE_MODE', 'precise'))
    parser.add_argument('--run', action='store_true')
    parser.add_argument('--require-regression', action='append', default=[], metavar='FILE',
                        help='Fail if this regression file is absent or filtered in the necessary plan; repeatable. Does not prove execution.')
    parser.add_argument('--main-prepublication', action='store_true', help='Show the MAIN plan for publication targets at committed HEAD')
    parser.add_argument('--main-release-scope', help='Explicit publisher component scope for a local MAIN plan')
    parser.add_argument('--delivery', action='store_true', help='Include delivery verification in the local/manual plan')
    parser.add_argument('--classify', action='store_true',
                        help='Print whether the diff contains executable changes without loading Node dependencies')
    args = parser.parse_args()
    if args.require_regression and args.classify:
        parser.error('--require-regression cannot be combined with --classify')
    if args.main_release_scope is not None and not args.main_prepublication:
        parser.error('--main-release-scope requires --main-prepublication')
    root = Path(git(Path.cwd(), 'rev-parse', '--show-toplevel').strip())
    files = changed_files(root, args.base, args.committed)
    if args.classify:
        print(str(classify_changes(root, files, args.base, args.committed) != 'docs').lower())
        return
    ci_evidence = sys.modules.get('ci_evidence')
    if ci_evidence is None:
        from engineering.testing import ci_evidence
    make_plan = ci_evidence.make_plan
    main_options = {}
    if args.main_prepublication:
        head = git(root, 'rev-parse', 'HEAD').strip()
        main_options['main_release_scope'] = (ci_evidence.parse_main_release_scope(args.main_release_scope) if args.main_release_scope is not None
                                              else ci_evidence.read_main_release_scope(root, head))
    necessary = make_plan(root, args.base, 0, 'local',
                          'shadow' if args.mode == 'shadow' else 'inherit', args.committed, pr_gate=not (args.delivery or args.main_prepublication),
                          main_prepublication=args.main_prepublication,
                          excluded_platforms=['macos'] if args.main_prepublication else (), **main_options)
    try:
        regressions = verify_regressions(root, necessary, args.require_regression)
    except ValueError as error:
        parser.error(str(error))
    isolated = {'install', 'handover', 'upgrade', 'product', 'browser'}
    checks = [shlex.join(unit['command']) for unit in necessary['units']
              if unit['platform'] == 'linux' and unit['lane'] not in isolated]
    deferred = [unit['platform'] + ':' + unit['key'] for unit in necessary['units']
                if unit['platform'] != 'linux' or unit['lane'] in isolated]
    result = dict(scope='necessary', checks=checks, execution={'checks': checks}, necessary=necessary,
                  deferredToCI=deferred, deferredReason='Isolated platform/browser acceptance requires Actions; local checks do not prove platform acceptance.')
    if args.require_regression:
        result['regressions'] = regressions
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
    if args.run:
        run_checks(root, result)
