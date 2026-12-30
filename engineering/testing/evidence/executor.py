# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import collections
import copy
import hashlib
import json
import os
import platform as host_platform
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

_REAL_SUBPROCESS_RUN = subprocess.run

from engineering.testing.container_inputs import CONSUMERS, materialize, validate_input
from engineering.testing.test_scope import HANDOVER_TEST, git

from .identity import (
    ARTIFACT_TESTS,
    BUILD_ENV,
    CI_PROTOCOL,
    CONCURRENT_SERIAL_TESTS,
    WORKTREE_WRITABLE_TESTS,
    FINGERPRINT_VERSION,
    FUNCTIONAL_SECONDS,
    L2_ARTIFACT_TESTS,
    LANES,
    LINUX_INSTALL_TEST,
    PLATFORMS,
    PUBLICATION_CONSUMERS,
    PUBLICATION_KEYS,
    PUBLICATIONS,
    REGISTRY_REPLAY_TEST,
    RUNTIME,
    SCHEMA,
    artifact_hashes,
    delivery_artifact_digest,
    digest,
    environments_equal,
    execution_commit,
    execution_runner_pool,
    input_state,
    publication_proof,
    qualification_unit,
    read_json,
    runtime_environment,
    selection_identity,
    unit_environments_equal,
    unit_id,
    unit_lane,
    validate_runner_provenance,
    verify_artifact_files,
    write_json,
)
from .planner import _uses_browser


def execution_units(plan, platform, lane='all', job=None):
    if lane not in ('all', *LANES):
        raise ValueError('Unknown execution lane')
    selected = [u for u in plan['units'] if u['platform'] == platform
                and (lane == 'all' or u['lane'] == lane)]
    if job is not None:
        jobs = [j for j in plan['jobs'] if j['id'] == job and j.get('platform') in (None, platform)
                and (lane == 'all' or j['lane'] == lane)]
        if len(jobs) != 1:
            raise ValueError('Unknown or mismatched execution job')
        keys = jobs[0]['units']
        if not keys:
            return []
        selected = [u for u in selected if unit_id(u) in keys and u['lane'] == jobs[0]['lane']]
        if len(keys) != len(set(keys)) or {unit_id(u) for u in selected} != set(keys):
            raise ValueError('Invalid execution job assignment')
    pools = {execution_runner_pool(platform, unit_lane(u), plan.get('runnerPool', 'self-hosted')) for u in selected}
    if len(pools) > 1:
        raise ValueError('Mixed runner pools require separate execution lanes')
    if job is None and any(j['platform'] == platform and (lane == 'all' or j['lane'] == lane)
                           and j['group'] != j['lane'] for j in plan.get('jobs', [])):
        raise ValueError('Sharded lane requires an explicit execution job')
    return selected


def producer_identity_matches(manifest, plan):
    source, current = manifest['identity'], plan['identity']
    return (manifest['planId'] == plan['planId']
            and all(source.get(field) == current.get(field) for field in ('repository', 'pr', 'head', 'base', 'run', 'candidate', 'tree', 'executor'))
            and isinstance(source.get('attempt'), int) and 1 <= source['attempt'] <= current['attempt'])


def verified_artifact(root, plan, decisions):
    artifact = read_json(root / 'dist/ci-artifacts.json')
    package = decisions.get('linux:check:npm run package')
    inherited = (package and package['action'] == 'inherit'
                 and artifact['identity'] == package['result']['source']
                 and artifact['files'] == package['result'].get('artifacts'))
    if not producer_identity_matches(artifact, plan) and not inherited:
        raise ValueError('Installer artifact candidate/source mismatch')
    verify_artifact_files(root, artifact['files'])
    return artifact


def verified_publication_proof(root, artifact, plan, decisions, *, producer='publication'):
    publication = read_json(root / PUBLICATIONS[producer]['manifest'])
    source = publication.get('identity')
    proof = publication.get('publication', {})
    if not isinstance(source, dict) or not isinstance(proof, dict) or proof.get('source') != source:
        raise ValueError('Published fixture producer identity mismatch')
    decision = decisions.get('linux:' + PUBLICATIONS[producer]['key'])
    inherited = (decision and decision['action'] == 'inherit'
                 and source == decision['result']['source']
                 and proof == decision['result'].get('publication')
                 and artifact['identity'] == decision['result'].get('artifactSource')
                 and artifact['files'] == decision['result'].get('artifacts'))
    if not producer_identity_matches(publication, plan) and not inherited:
        raise ValueError('Published fixture producer identity mismatch')
    if publication_proof(root, artifact, source, producer=producer) != proof:
        raise ValueError('Published fixture transport proof mismatch')
    return proof


def _parse_workers(workers):
    if workers is not None:
        value = workers
    else:
        raw = os.getenv('ICODE_CI_WORKERS', '1').strip()
        try:
            value = int(raw)
        except ValueError as error:
            raise ValueError(f'ICODE_CI_WORKERS must be a positive integer, got {raw!r}') from error
    if value < 1:
        raise ValueError(f'Execution workers must be >= 1, got {value}')
    return value


def _resolve_pg_urls(workers):
    raw = os.getenv('ICODE_TEST_PG_URLS', '').strip()
    if raw:
        urls = json.loads(raw)
        if (not isinstance(urls, list) or len(urls) < workers
                or any(not isinstance(u, str) or not u.strip() for u in urls)
                or len(set(urls)) != len(urls)):
            raise ValueError(f'ICODE_TEST_PG_URLS must list at least {workers} distinct PostgreSQL URLs')
        return urls[:workers]
    if os.getenv('ICODE_TEST_PG_URL', '').strip():
        raise ValueError('Concurrent lane execution requires ICODE_TEST_PG_URLS with an isolated PostgreSQL instance per worker')
    return None


def _is_concurrent_safe(unit):
    key = unit['key']
    if (key == REGISTRY_REPLAY_TEST or key == 'check:npm run package'
            or key in PUBLICATION_KEYS or key in CONSUMERS or key in CONCURRENT_SERIAL_TESTS):
        return False
    return unit['platform'] == 'linux' and unit.get('lane') in ('functional', 'public')


def execute(root, plan, decisions, platform, output, lane='all', job=None, workers=None):
    if plan.get('protocol') != CI_PROTOCOL:
        raise ValueError('Execution plan protocol mismatch; a current plan is required')
    resolved_workers = _parse_workers(workers)
    frozen_identity = plan['identity']
    if os.getenv('GITHUB_RUN_ID') == plan['identity']['run']:
        attempt = int(os.environ['GITHUB_RUN_ATTEMPT'])
        if attempt < plan['identity']['attempt']:
            raise ValueError('Execution predates frozen plan')
        plan = {**plan, 'identity': {**plan['identity'], 'attempt': attempt}}
    if job is not None:
        lane = next((j['lane'] for j in plan['jobs'] if j['id'] == job), None)
        if lane is None:
            write_json(output, {
                'schema': SCHEMA, 'protocol': CI_PROTOCOL, 'fingerprintVersion': FINGERPRINT_VERSION,
                'identity': plan['identity'], 'planId': plan['planId'], 'platform': platform,
                'lane': 'none', 'jobId': job, 'results': {}, 'host': host_platform.platform(),
                'preparationSeconds': None, 'skipped': True,
                'reason': f'no planned job for {job}',
            })
            return 0
    selected = execution_units(plan, platform, lane, job)
    if job is not None and not selected:
        write_json(output, {
            'schema': SCHEMA, 'protocol': CI_PROTOCOL, 'fingerprintVersion': FINGERPRINT_VERSION,
            'identity': plan['identity'], 'planId': plan['planId'], 'platform': platform,
            'lane': lane, 'jobId': job, 'results': {}, 'host': host_platform.platform(),
            'preparationSeconds': None, 'skipped': True,
            'reason': f'no planned units for job {job}',
        })
        return 0
    if any(decisions[unit_id(unit)].get('action') not in ('execute', 'inherit', 'retain', 'planned') for unit in selected):
        raise ValueError('Unknown execution decision action')
    if any(unit.get('lane') == 'qualification' for unit in selected):
        if (any(unit['lane'] != 'qualification' or not qualification_unit(unit)
                or decisions[unit_id(unit)].get('action') != 'execute' for unit in selected)
                or not decisions.get('__revalidation')):
            raise ValueError('Qualification lane accepts only exact metadata Docker input probes')
    if git(root, 'rev-parse', 'HEAD').strip() != execution_commit(plan['identity']):
        raise ValueError('Checked-out candidate differs from the plan')
    environment = runtime_environment()
    if os.getenv('CI') == 'true':
        validate_runner_provenance(platform, environment, execution_runner_pool(platform, unit_lane(selected[0]) if selected else lane, plan.get('runnerPool', 'self-hosted')))
    expected = PLATFORMS[platform][0]
    actual = subprocess.check_output(['node', '-p', 'process.platform + " " + process.version'], text=True).strip()
    environment['node'] = actual.split()[1]
    if any(u['platform'] == platform and u['command'][0] in ('node', 'npm') for u in plan['units']) and actual != f'{expected} {RUNTIME}':
        raise ValueError(f'Runtime mismatch: expected {expected} {RUNTIME}, got {actual}')
    results = {}
    snapshot = {'schema': SCHEMA, 'protocol': CI_PROTOCOL, 'fingerprintVersion': FINGERPRINT_VERSION,
                'identity': plan['identity'], 'planId': plan['planId'],
                'platform': platform, 'lane': lane, 'jobId': job, 'results': results, 'host': host_platform.platform(),
                'preparationSeconds': time.time() - float(os.environ['ICODE_CI_JOB_STARTED']) if os.getenv('ICODE_CI_JOB_STARTED') else None}
    snapshot_lock = threading.Lock()

    def save_result(key, value):
        with snapshot_lock:
            results[key] = copy.deepcopy(value)
            write_json(output, snapshot)

    active_children = set()
    active_lock = threading.RLock()
    cancel_state = {'signal': None}

    def forward_cancel(signum, _frame):
        with active_lock:
            if cancel_state['signal'] is None:
                cancel_state['signal'] = signum
            children = list(active_children)
        for proc in children:
            try:
                proc.send_signal(signum)
            except ProcessLookupError:
                pass

    def run_managed_command(command, cwd, env):
        if os.name == 'nt' or subprocess.run is not _REAL_SUBPROCESS_RUN:
            return subprocess.run(command, cwd=cwd, env=env)
        with active_lock:
            if cancel_state['signal'] is not None:
                return subprocess.CompletedProcess(command, 128 + cancel_state['signal'])
            proc = subprocess.Popen(command, cwd=cwd, env=env)
            active_children.add(proc)
        try:
            returncode = proc.wait()
        finally:
            with active_lock:
                active_children.discard(proc)
        return subprocess.CompletedProcess(command, returncode)

    def run_unit(unit, pg_slot_queue=None, concurrent=False):
        with active_lock:
            if cancel_state['signal'] is not None:
                return True
        key = unit_id(unit)
        for path, expected_hash in unit.get('inputs', {}).items():
            actual_hash = hashlib.sha256((root / path).read_bytes()).hexdigest() if (root / path).is_file() else None
            if actual_hash != expected_hash:
                raise ValueError('Input changed after planning: ' + path)
        if 'conditions' in unit and f'{sys.version_info.major}.{sys.version_info.minor}' != unit['conditions']['python']:
            raise ValueError('Python runtime differs from planned conditions')
        if 'conditions' in unit and {k: os.getenv(k) for k in BUILD_ENV} != unit['conditions']['environment']:
            raise ValueError('Build/test environment differs from planned conditions')
        decision = decisions[key]
        if decision.get('action') not in ('execute', 'inherit', 'retain', 'planned'):
            raise ValueError('Unknown execution decision action')
        if decision['action'] == 'planned':
            proof = plan.get('containerInputs', {}).get(unit['command'][2]) if qualification_unit(unit) else None
            validate_input(proof, frozen_identity, plan['selection'], unit)
            if decision.get('result') != plan.get('planningResults', {}).get(key):
                raise ValueError('Planning probe result differs from its frozen receipt')
            save_result(key, decision['result'])
            return False
        if decision['action'] == 'retain':
            metadata = decisions.get('__revalidation')
            if not metadata or metadata['identity'] != plan['identity'] or metadata['selection'] != selection_identity(plan):
                raise ValueError('Unbound metadata retention decision')
        unit_environment = dict(environment)
        container_input = None
        runtime_image = None
        if unit['platform'] == 'linux' and unit['key'] in CONSUMERS:
            tag = CONSUMERS[unit['key']]
            container_input = plan.get('containerInputs', {}).get(tag)
            preparation = {'status': 'incomplete', 'complete': False, 'source': plan['identity'],
                'fingerprint': unit['fingerprint'], 'execution': 'executed', 'started': False,
                'environment': unit_environment, 'containerInput': container_input,
                'reason': 'container input materialization before test start'}
            if 'inputs' in unit:
                preparation['inputState'] = input_state(unit)
            save_result(key, preparation)
            try:
                probe_unit = next((u for u in plan['units'] if unit_id(u) == 'linux:check:docker pull ' + tag), None)
                if probe_unit is None:
                    raise ValueError('Container consumer has no frozen input probe')
                validate_input(container_input, frozen_identity, plan['selection'], probe_unit)
                runtime_image = materialize(container_input)
                unit_environment['dockerImage'] = container_input['image']
                if decision.get('containerInput'):
                    previous = decision.get('result', {}).get('environment')
                    if (decision['containerInput'] != container_input['probeId'] or not isinstance(previous, dict)
                            or not environments_equal({**previous, 'dockerImage': container_input['image']}, unit_environment)):
                        raise ValueError('Container change cannot authorize a different physical execution environment')
            except Exception as error:
                preparation['materializationError'] = {'type': type(error).__name__,
                    'message': str(error)[:4096], 'truncated': len(str(error)) > 4096}
                save_result(key, preparation)
                raise
        if decision['action'] == 'retain':
            old = decision['result']
            if old is None:
                return False
            if (isinstance(old.get('environment'), dict) and set(old['environment']) == set(unit_environment)
                    and not unit_environments_equal(unit, old['environment'], unit_environment)):
                raise ValueError('Metadata execution environment changed; a fresh plan is required')
            else:
                save_result(key, {**old, 'execution': 'retained'})
                return False
        delivery_digest = None
        if unit['key'] in L2_ARTIFACT_TESTS and plan.get('gateScope') in ('main-delivery', 'main-prepublication'):
            delivery_digest = delivery_artifact_digest(root)
            if decision['action'] == 'inherit' and decision.get('l2Delivery') and delivery_digest != decision['result'].get('deliveryArtifactDigest'):
                decision = {'action': 'execute', 'reason': 'current package layout inputs differ from L2 output'}
        if decision['action'] == 'inherit' and (unit['key'] in ARTIFACT_TESTS or unit['key'] in PUBLICATION_CONSUMERS):
            package = decisions.get('linux:check:npm run package')
            if package and (package['action'] == 'execute' or decision.get('verifyArtifacts') is True):
                manifest = verified_artifact(root, plan, decisions)
                if manifest['files'] != decision['result'].get('artifacts'):
                    old_files = decision['result'].get('artifacts', {})
                    decision = {'action': 'execute', 'reason': 'actual built artifact changed',
                                'artifactChanges': sorted(path for path in manifest['files'].keys() | old_files.keys()
                                                          if manifest['files'].get(path) != old_files.get(path))}
        if decision['action'] == 'inherit' and unit['key'] in PUBLICATION_CONSUMERS:
            artifact = verified_artifact(root, plan, decisions)
            proof = verified_publication_proof(root, artifact, plan, decisions, producer=PUBLICATION_CONSUMERS[unit['key']])
            if proof != decision['result'].get('publication'):
                previous = decision['result'].get('publication', {})
                decision = {'action': 'execute', 'reason': 'actual published fixture changed',
                            'publicationChanges': sorted(field for field in proof.keys() | previous.keys()
                                                         if proof.get(field) != previous.get(field))}
        if decision['action'] == 'inherit' and unit['key'] in PUBLICATION_KEYS:
            artifact = verified_artifact(root, plan, decisions)
            verified_publication_proof(root, artifact, plan, decisions, producer=PUBLICATION_KEYS[unit['key']])
        if decision['action'] == 'inherit' and unit_environments_equal(unit, decision['result'].get('environment'), unit_environment):
            save_result(key, {**decision['result'], 'execution': 'inherited'})
            return False
        if decisions.get('__revalidation') and decision['action'] == 'inherit':
            raise ValueError('Metadata execution environment changed; a fresh plan is required')
        record = {'status': 'incomplete', 'complete': False, 'source': plan['identity'],
                  'fingerprint': unit['fingerprint'], 'execution': 'executed', 'started': True,
                  'environment': unit_environment, 'reason': 'runtime changed after planning' if decision['action'] == 'inherit' else decision.get('reason', 'required execution')}
        if delivery_digest is not None:
            record['deliveryArtifactDigest'] = delivery_digest
        if 'inputs' in unit:
            record['inputState'] = input_state(unit)
        for field in ('changes', 'artifactChanges', 'publicationChanges'):
            if field in decision:
                record[field] = decision[field]
        if container_input is not None:
            record['containerInput'] = container_input
            record['runtimeImage'] = runtime_image
        save_result(key, record)
        started = time.monotonic()
        if os.name != 'nt' and not concurrent:
            import resource
            before_usage = resource.getrusage(resource.RUSAGE_CHILDREN)
        pg_url = pg_slot_queue.get() if pg_slot_queue is not None else None
        unit_tmp = None
        try:
            env = dict(os.environ)
            env['PATH'] = str(root / 'node_modules/.bin') + os.pathsep + env.get('PATH', '')
            if platform == 'linux' and os.name != 'nt':
                runner_temp = env.get('RUNNER_TEMP', '').strip()
                tmp_parent = runner_temp if runner_temp and Path(runner_temp).is_dir() else None
                unit_tmp = tempfile.mkdtemp(prefix='u-', dir=tmp_parent)
                env['TMPDIR'] = unit_tmp
            if pg_url is not None:
                env['ICODE_TEST_PG_URL'] = pg_url
                env.pop('ICODE_TEST_PG_URLS', None)
            if container_input is not None:
                env['ICODE_CI_CONTAINER_INPUT'] = json.dumps(container_input)
                env['ICODE_CI_CONTAINER_MODE'] = 'planned'
                env['ICODE_CI_CONTAINER_RUNTIME_IMAGE'] = runtime_image
            if unit['key'] == LINUX_INSTALL_TEST:
                env.pop('ICODE_RUN_LINUX_INSTALL_TESTS', None)
            report_path = Path(output).parent / (digest(key)[:16] + '.node.json')
            is_node = unit['key'].endswith('.test.ts')
            if is_node:
                env['ICODE_TEST_EVIDENCE_DIR'] = str((Path(output).parent / 'observations' / digest(key)[:16]).resolve())
                env['ICODE_TEST_RESULTS'] = str(report_path.resolve())
                env['ICODE_TEST_SOURCE_SHA'] = execution_commit(plan['identity'])
                env['ICODE_TEST_BASE_SHA'] = plan['identity']['base']
            if platform != 'linux':
                env['ICODE_RUN_PLATFORM_INSTALL_TESTS'] = 'true'
            if unit['key'] == HANDOVER_TEST:
                env['ICODE_RUN_CORE_HANDOVER_PLATFORM_TESTS'] = '1'
                if platform == 'linux':
                    env['ICODE_HANDOVER_SYSTEMD_MODE'] = 'system'
            command = list(unit['command'])
            if os.name == 'nt' and command[0] == 'npm':
                command[0] = 'npm.cmd'
            if unit['key'] in ARTIFACT_TESTS or unit['key'] in PUBLICATION_CONSUMERS:
                env['ICODE_TEST_ARTIFACT_MANIFEST'] = str(root / 'dist/ci-artifacts.json')
                artifact = verified_artifact(root, plan, decisions)
                record['artifactSource'] = artifact['identity']
                record['artifacts'] = artifact['files']
            if unit['key'] in PUBLICATION_CONSUMERS:
                proof = verified_publication_proof(root, artifact, plan, decisions, producer=PUBLICATION_CONSUMERS[unit['key']])
                env['ICODE_TEST_PUBLICATION_FIXTURE'] = str(root / PUBLICATIONS[PUBLICATION_CONSUMERS[unit['key']]]['directory'])
                env['ICODE_TEST_PUBLICATION_SOURCE'] = execution_commit(proof['source'])
                record['publication'] = proof
            if unit['key'] in PUBLICATION_KEYS:
                artifact = verified_artifact(root, plan, decisions)
                record['artifacts'] = artifact['files']
                record['artifactSource'] = artifact['identity']
                if decision['action'] == 'inherit':
                    shutil.rmtree(root / PUBLICATIONS[PUBLICATION_KEYS[unit['key']]]['directory'])
                    (root / PUBLICATIONS[PUBLICATION_KEYS[unit['key']]]['manifest']).unlink()
            if (unit['key'] == REGISTRY_REPLAY_TEST and platform == 'linux'
                    and env.get('GITHUB_ACTIONS') == 'true'
                    and (env.get('RUNNER_ENVIRONMENT') == 'self-hosted' or env.get('ICODE_RUNNER_ENVIRONMENT'))
                    and not env.get('ICODE_CI_RESOURCE_RECEIPT')):
                command = ['python3', 'engineering/ci/self-hosted/linux-resource.py', 'run',
                           '--resource', 'client-update-registry', '--job', 'registry-replay-' + digest(key)[:16],
                           '--receipt', str((Path(output).parent / ('registry-resource-' + digest(key)[:16] + '.json')).resolve()),
                           '--', *command]
            if (concurrent and platform == 'linux' and sys.platform == 'linux'
                    and unit['key'] not in WORKTREE_WRITABLE_TESTS):
                ro_script = Path(__file__).with_name('ro_worktree.py')
                command = [sys.executable, '-B', str(ro_script), '--root', str(root), '--', *command]
            completed = run_managed_command(command, cwd=root, env=env)
        finally:
            if unit_tmp is not None and os.path.exists(unit_tmp):
                def _chmod_and_retry(func, path, exc):
                    if isinstance(exc, PermissionError):
                        os.chmod(os.path.dirname(path), 0o700)
                        os.chmod(path, 0o700)
                        func(path)
                    else:
                        raise exc
                shutil.rmtree(unit_tmp, onexc=_chmod_and_retry)
            if pg_url is not None and pg_slot_queue is not None:
                pg_slot_queue.put(pg_url)
        if cancel_state['signal'] is not None:
            return True
        record.update(durationSeconds=time.monotonic() - started, exitCode=completed.returncode,
                      status='passed' if completed.returncode == 0 else 'failed', complete=True)
        if os.name != 'nt' and not concurrent:
            usage = resource.getrusage(resource.RUSAGE_CHILDREN)
            record['resources'] = {'userSeconds': usage.ru_utime - before_usage.ru_utime,
                                   'systemSeconds': usage.ru_stime - before_usage.ru_stime,
                                   'childrenCumulativePeakRssBytes': usage.ru_maxrss * (1 if sys.platform == 'darwin' else 1024)}
        elif concurrent:
            record['resources'] = {'cpuAccounting': 'shared across concurrent lane workers'}
        else:
            record['resources'] = {'cpuAccounting': 'unavailable on this Python platform'}
        if command[:2] == ['docker', 'pull'] and completed.returncode == 0:
            record['image'] = subprocess.check_output(['docker', 'image', 'inspect', command[2], '--format', '{{.Id}}'], text=True).strip()
        if unit['key'] == 'check:npm run package' and completed.returncode == 0:
            record['artifacts'] = artifact_hashes(root)
            record['deliveryArtifactDigest'] = delivery_artifact_digest(root)
            write_json(root / 'dist/ci-artifacts.json', {'identity': plan['identity'], 'planId': plan['planId'], 'files': record['artifacts']})
        if is_node:
            evidence = read_json(report_path)
            observed = [f for f in evidence['files'] if f['file'] == unit['key']]
            complete = len(observed) == 1 and observed[0]['complete'] and evidence['complete'] and not evidence['filtered']
            record.update(complete=complete, scenarios=observed[0]['scenarios'] if observed else [],
                          invocation=evidence['invocation'])
            if unit['key'] == HANDOVER_TEST:
                expected_scenario = ('Windows Scheduled Task Job preserves Core during Daemon replacement and stops all owned processes'
                                     if platform == 'windows' else
                                     'platform service keeps Core alive across Daemon replacement and stops the adopted Core')
                actual_scenarios = [s for s in record['scenarios'] if s['name'] == expected_scenario]
                if len(actual_scenarios) != 1 or actual_scenarios[0]['status'] != 'passed':
                    record['status'] = 'failed'
                    record['reason'] = 'Required real platform handover scenario did not pass'
            if not complete and record['status'] == 'passed':
                record['status'] = 'incomplete'
        if unit['key'] in PUBLICATION_KEYS and record['status'] == 'passed':
            proof = publication_proof(root, artifact, plan['identity'], producer=PUBLICATION_KEYS[unit['key']])
            record['publication'] = proof
            write_json(root / PUBLICATIONS[PUBLICATION_KEYS[unit['key']]]['manifest'], {'identity': plan['identity'], 'planId': plan['planId'], 'publication': proof})
        save_result(key, record)
        if record['status'] != 'passed':
            detail = record.get('reason') or (
                'exit=%s complete=%s scenarios=%s invocation=%s' % (
                    record.get('exitCode'), record.get('complete'),
                    len(record.get('scenarios') or []), record.get('invocation')))
            print('ci-evidence: %s %s (%s)' % (record['status'], key, detail), file=sys.stderr, flush=True)
        return record['status'] != 'passed'

    previous_handlers = {}
    if os.name != 'nt' and threading.current_thread() is threading.main_thread():
        for signum in (signal.SIGINT, signal.SIGTERM):
            previous_handlers[signum] = signal.signal(signum, forward_cancel)
    try:
        failed = False
        if resolved_workers == 1 or len(selected) <= 1 or platform != 'linux' or lane not in ('functional', 'public'):
            for unit in selected:
                if cancel_state['signal'] is not None:
                    break
                failed |= run_unit(unit)
            if cancel_state['signal'] is not None:
                return 128 + cancel_state['signal']
            return 1 if failed else 0

        concurrent_units = [u for u in selected if _is_concurrent_safe(u)]
        serial_units = [u for u in selected if not _is_concurrent_safe(u)]
        if len(concurrent_units) <= 1:
            for unit in selected:
                if cancel_state['signal'] is not None:
                    break
                failed |= run_unit(unit)
            if cancel_state['signal'] is not None:
                return 128 + cancel_state['signal']
            return 1 if failed else 0

        worker_count = min(resolved_workers, len(concurrent_units))
        pg_urls = _resolve_pg_urls(worker_count)
        pg_slot_queue = None
        if pg_urls is not None:
            pg_slot_queue = queue.Queue()
            for url in pg_urls:
                pg_slot_queue.put(url)
        browser_queue = collections.deque(sorted(
            [u for u in concurrent_units if _uses_browser(root, u)],
            key=lambda u: (-FUNCTIONAL_SECONDS.get(u['key'], 10), unit_id(u)),
        ))
        other_queue = collections.deque(sorted(
            [u for u in concurrent_units if not _uses_browser(root, u)],
            key=lambda u: (-FUNCTIONAL_SECONDS.get(u['key'], 10), unit_id(u)),
        ))
        schedule_lock = threading.Lock()
        browser_active = False

        def worker_loop():
            nonlocal browser_active
            worker_failed = 0
            while True:
                if cancel_state['signal'] is not None:
                    return worker_failed
                with schedule_lock:
                    if cancel_state['signal'] is not None:
                        return worker_failed
                    if not browser_active and browser_queue:
                        unit = browser_queue.popleft()
                        browser_active = True
                        is_browser = True
                    elif other_queue:
                        unit = other_queue.popleft()
                        is_browser = False
                    else:
                        return worker_failed
                try:
                    worker_failed |= run_unit(unit, pg_slot_queue, True)
                finally:
                    if is_browser:
                        with schedule_lock:
                            browser_active = False

        with ThreadPoolExecutor(max_workers=worker_count) as executor:
            futures = [executor.submit(worker_loop) for _ in range(worker_count)]
            for future in futures:
                failed |= future.result()
        for unit in serial_units:
            if cancel_state['signal'] is not None:
                break
            failed |= run_unit(unit)
        if cancel_state['signal'] is not None:
            return 128 + cancel_state['signal']
        return 1 if failed else 0
    finally:
        for signum, handler in previous_handlers.items():
            signal.signal(signum, handler)
