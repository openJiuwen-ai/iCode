# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolve and materialize the two explicitly declared CI container inputs."""
import hashlib
from datetime import datetime, timezone
import http.client
import json
import re
import ssl
import subprocess
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from engineering.testing.ci_environment import environment_identity, environments_equal
from engineering.testing.evidence_inputs import input_state_digest

OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
OCI_CONFIG = 'application/vnd.oci.image.config.v1+json'
REGISTRY_LIMIT = 1024 * 1024
RETRY_DELAYS = (2, 5, 10)
_TRANSIENT_PROXY_TUNNEL = re.compile(r'^Tunnel connection failed: (502|503|504)\b')
_TRANSIENT_DOCKER_PULL = re.compile(
    r'tls handshake timeout'
    r'|i/o timeout'
    r'|client\.timeout exceeded'
    r'|net/http:\s*request canceled'
    r'|connection reset by peer'
    r'|unexpected eof'
    r'|:\s*eof\b'
    r'|proxyconnect tcp'
    r'|502 bad gateway|503 service unavailable|504 gateway timeout|429 too many requests|toomanyrequests'
    r'|received unexpected http status:\s*(?:429|502|503|504)\b'
    r'|temporary failure in name resolution'
    r'|server misbehaving',
    re.IGNORECASE,
)
_REGISTRY_RETRYABLE_EXCEPTIONS = (
    urllib.error.HTTPError,
    urllib.error.URLError,
    TimeoutError,
    ConnectionResetError,
    BrokenPipeError,
    ssl.SSLEOFError,
    http.client.RemoteDisconnected,
    http.client.IncompleteRead,
)


def _retryable_registry_failure(error):
    if isinstance(error, urllib.error.HTTPError):
        return f'HTTP {error.code}' if error.code in (429, 502, 503, 504) else None
    if isinstance(error, http.client.RemoteDisconnected):
        return 'remote disconnected'
    if isinstance(error, http.client.IncompleteRead):
        return 'incomplete read'
    if isinstance(error, ConnectionResetError):
        return 'connection reset'
    if isinstance(error, BrokenPipeError):
        return 'broken pipe'
    if isinstance(error, ssl.SSLEOFError):
        return 'TLS EOF'
    if isinstance(error, urllib.error.URLError):
        reason = error.reason
        if isinstance(reason, TimeoutError):
            return 'timeout'
        if isinstance(reason, http.client.RemoteDisconnected):
            return 'remote disconnected'
        if isinstance(reason, ConnectionResetError):
            return 'connection reset'
        if isinstance(reason, BrokenPipeError):
            return 'broken pipe'
        if isinstance(reason, ssl.SSLEOFError):
            return 'TLS EOF'
        if type(reason) is OSError:
            match = _TRANSIENT_PROXY_TUNNEL.match(str(reason))
            if match:
                return f'proxy tunnel HTTP {match.group(1)}'
        return None
    if isinstance(error, TimeoutError):
        return 'timeout'
    return None


def _transient_docker_pull_failure(stderr, stdout=''):
    for text in (stderr or '', stdout or ''):
        match = _TRANSIENT_DOCKER_PULL.search(text)
        if match:
            return match.group(0)
    return None


def _docker_pull(reference):
    command = ['docker', 'pull', reference]
    retries = 0
    while True:
        try:
            completed = subprocess.run(command, capture_output=True, text=True, timeout=180)
        except subprocess.TimeoutExpired as error:
            for stream in (error.stdout, error.stderr):
                if stream:
                    sys.stderr.write(stream if isinstance(stream, str) else stream.decode('utf-8', 'replace'))
            sys.stderr.flush()
            if retries == len(RETRY_DELAYS):
                raise
            delay = RETRY_DELAYS[retries]
            retries += 1
            print(f'docker pull {reference} timed out, retry {retries}/{len(RETRY_DELAYS)} in {delay}s',
                  file=sys.stderr, flush=True)
            time.sleep(delay)
            continue
        if completed.stdout:
            sys.stderr.write(completed.stdout)
        if completed.stderr:
            sys.stderr.write(completed.stderr)
        sys.stderr.flush()
        if completed.returncode == 0:
            return
        failure = _transient_docker_pull_failure(completed.stderr, completed.stdout)
        if failure is None or retries == len(RETRY_DELAYS):
            raise subprocess.CalledProcessError(
                completed.returncode, command, output=completed.stdout, stderr=completed.stderr)
        delay = RETRY_DELAYS[retries]
        retries += 1
        print(f'docker pull {reference} transient error ({failure}), retry {retries}/{len(RETRY_DELAYS)} in {delay}s',
              file=sys.stderr, flush=True)
        time.sleep(delay)


class NoRegistryRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError('Official container registry redirects are forbidden')


class OfficialRegistry:
    def __init__(self, tag):
        if tag not in CONSUMERS.values():
            raise ValueError('Unknown official container input')
        self.repository = tag.rsplit(':', 1)[0]
        self.opener = urllib.request.build_opener(NoRegistryRedirect())
        raw, _ = self._fetch(
            'https://auth.docker.io/token?service=registry.docker.io'
            + '&scope=repository:library/' + self.repository + ':pull',
            label='Docker registry token',
        )
        if len(raw) > REGISTRY_LIMIT:
            raise ValueError('Official registry token response exceeds limit')
        self.token = json.loads(raw)['token']
        if not isinstance(self.token, str) or not self.token or len(self.token) > 16384:
            raise ValueError('Official registry token is invalid')

    def _fetch(self, url, headers=None, *, label='Docker registry'):
        retries = 0
        while True:
            request = urllib.request.Request(url, headers=dict(headers or {}))
            try:
                with self.opener.open(request, timeout=30) as response:
                    raw = response.read(REGISTRY_LIMIT + 1)
                    resp_headers = response.headers
                return raw, resp_headers
            except _REGISTRY_RETRYABLE_EXCEPTIONS as error:
                failure = _retryable_registry_failure(error)
                if failure is None or retries == len(RETRY_DELAYS):
                    raise
                if isinstance(error, urllib.error.HTTPError):
                    error.close()
                delay = RETRY_DELAYS[retries]
                retries += 1
                print(f'{label} {failure}, retry {retries}/{len(RETRY_DELAYS)} in {delay}s',
                      file=sys.stderr, flush=True)
                time.sleep(delay)

    def manifest(self, reference, media):
        raw, headers = self._fetch(
            'https://registry-1.docker.io/v2/library/'
            + self.repository + '/manifests/' + reference,
            headers={'Authorization': 'Bearer ' + self.token, 'Accept': media},
            label=f'Docker registry manifest ({self.repository})',
        )
        digest = headers.get('Docker-Content-Digest')
        content_type = headers.get('Content-Type')
        if len(raw) > REGISTRY_LIMIT:
            raise ValueError('Official registry manifest exceeds limit')
        if (digest != 'sha256:' + hashlib.sha256(raw).hexdigest()
                or reference.startswith('sha256:') and digest != reference
                or content_type != media):
            raise ValueError('Official registry manifest content identity mismatch')
        value = json.loads(raw)
        if not isinstance(value, dict) or value.get('schemaVersion') != 2 or value.get('mediaType') != media:
            raise ValueError('Official registry returned an unsupported OCI manifest')
        return value, len(raw)

    def input(self, tag):
        index, _ = self.manifest(tag.rsplit(':', 1)[1], OCI_INDEX)
        manifests = index.get('manifests')
        if not isinstance(manifests, list) or len(manifests) > 128:
            raise ValueError('Official OCI index has invalid platform descriptors')
        matches = [entry for entry in manifests if isinstance(entry, dict)
                   and entry.get('platform') == {'architecture': 'amd64', 'os': 'linux'}]
        if len(matches) != 1:
            raise ValueError('Official OCI Linux amd64 manifest is absent or ambiguous')
        selected = matches[0]
        if (selected.get('mediaType') != OCI_MANIFEST or not image_id(selected.get('digest'))
                or type(selected.get('size')) is not int or not 0 < selected['size'] <= REGISTRY_LIMIT):
            raise ValueError('Official OCI platform descriptor is invalid')
        child, size = self.manifest(selected['digest'], OCI_MANIFEST)
        config = child.get('config')
        if (size != selected['size'] or not isinstance(config, dict) or config.get('mediaType') != OCI_CONFIG
                or not image_id(config.get('digest')) or type(config.get('size')) is not int
                or not 0 < config['size'] <= REGISTRY_LIMIT):
            raise ValueError('Official OCI configuration identity is invalid')
        return self.repository + '@' + selected['digest'], config['digest']

CONSUMERS = {
    'framework/tests/system/client/linux-client-install.test.ts': 'node:24.14.1-bookworm-slim',
    'operations/tests/system/applications/deployment/business-ingress.test.ts': 'nginx:stable-alpine',
}


def checksum(value):
    return input_state_digest(value) if isinstance(value, dict) else hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def image_id(value):
    return isinstance(value, str) and re.fullmatch(r'sha256:[a-f0-9]{64}', value) is not None


def valid_reference(tag, reference):
    repository = tag.rsplit(':', 1)[0]
    return (isinstance(reference, str) and any(reference.startswith(prefix + '@')
            and image_id(reference[len(prefix) + 1:])
            for prefix in (repository, 'docker.io/library/' + repository)))


def inspect(reference):
    value = json.loads(subprocess.check_output(
        ['docker', 'image', 'inspect', reference, '--format', '{{json .}}'], text=True, timeout=30))
    if not isinstance(value, dict) or not image_id(value.get('Id')):
        raise ValueError('Container inspection has no exact image identity')
    if value.get('Os') != 'linux' or value.get('Architecture') != 'amd64':
        raise ValueError('CI container input is not the declared Linux amd64 image')
    return value


def resolve_input(identity, selection, unit, environment):
    tag = unit['command'][2]
    if (tag not in CONSUMERS.values() or unit['platform'] != 'linux'
            or unit['key'] != 'check:docker pull ' + tag or unit['command'] != ['docker', 'pull', tag]):
        raise ValueError('Unknown CI container input probe')
    started = time.monotonic()
    actual_started = datetime.now(timezone.utc).isoformat()
    reference, config_image = OfficialRegistry(tag).input(tag)
    _docker_pull(tag)
    proof = {'schema': 1, 'protocol': 11, 'source': identity, 'selection': selection,
             'unit': 'linux:' + unit['key'], 'fingerprint': unit['fingerprint'], 'tag': tag,
             'image': config_image, 'reference': reference, 'environment': environment,
             'os': 'linux', 'architecture': 'amd64'}
    proof['probeId'] = checksum(proof)
    runtime_image = materialize(proof)
    result = {'status': 'passed', 'complete': True, 'execution': 'executed', 'started': True,
              'inputState': {'inputs': unit['inputs'], 'conditions': unit['conditions']},
              'source': identity, 'fingerprint': unit['fingerprint'], 'environment': environment,
              'image': proof['image'], 'runtimeImage': runtime_image,
              'reference': proof['reference'], 'probeId': proof['probeId'],
              'actualStartedAt': actual_started, 'durationSeconds': time.monotonic() - started, 'exitCode': 0}
    return proof, result


def validate_input(proof, identity, selection, unit):
    fields = {'schema', 'protocol', 'source', 'selection', 'unit', 'fingerprint', 'tag',
              'image', 'reference', 'environment', 'probeId', 'os', 'architecture'}
    if (not isinstance(proof, dict) or set(proof) != fields or proof['schema'] != 1 or proof['protocol'] != 11
            or proof['source'] != identity or proof['selection'] != selection
            or proof['unit'] != 'linux:' + unit['key'] or proof['fingerprint'] != unit['fingerprint']
            or unit['command'] != ['docker', 'pull', proof['tag']] or proof['tag'] not in CONSUMERS.values()
            or not image_id(proof['image']) or not valid_reference(proof['tag'], proof['reference'])
            or not isinstance(proof['environment'], dict)
            or proof['os'] != 'linux' or proof['architecture'] != 'amd64'
            or proof['probeId'] != checksum({key: value for key, value in proof.items() if key != 'probeId'})):
        raise ValueError('Container input proof differs from its frozen probe')
    environment_identity(proof['environment'])


def materialize(proof):
    _docker_pull(proof['reference'])
    observed = inspect(proof['reference'])
    runtime_image = observed['Id']
    if (runtime_image not in (proof['image'], proof['reference'].split('@')[1])
            or inspect(runtime_image)['Id'] != runtime_image):
        raise ValueError('Worker container input differs from the planned image')
    return runtime_image


def runtime_image_matches(proof, value):
    return image_id(value) and value in (proof['image'], proof['reference'].split('@')[1])


def plan_inputs(plan, decisions, environment):
    inputs, results, changed = {}, {}, []
    metadata = decisions.get('__revalidation')
    for unit in plan['units']:
        if unit['command'][:2] != ['docker', 'pull']:
            continue
        proof, result = resolve_input(plan['identity'], plan['selection'], unit, environment)
        tag, key = proof['tag'], proof['unit']
        previous = decisions[key].get('previous')
        if metadata is not None and previous is not None and not environments_equal(previous.get('environment'), environment):
            raise ValueError('Container probe environment changed; physical runner qualification is required')
        inputs[tag], results[key] = proof, result
        decisions[key] = {'action': 'planned', 'reason': 'container input resolved before dispatch',
                          'result': result, 'previous': previous}
        unit['lane'] = 'qualification'
    for unit in plan['units']:
        tag = CONSUMERS.get(unit['key']) if unit['platform'] == 'linux' else None
        if tag is None:
            continue
        if tag not in inputs:
            raise ValueError('Necessary container consumer has no current input probe')
        if metadata is None:
            continue
        key = 'linux:' + unit['key']
        previous = decisions[key].get('result')
        if previous is None:
            continue
        old_image = previous.get('environment', {}).get('dockerImage')
        if not image_id(old_image):
            raise ValueError('Container consumer has no verified original image identity')
        if inputs[tag]['image'] == old_image:
            continue
        if 'build' in unit.get('consumes', []):
            producer = decisions.get('linux:check:npm run package', {})
            if (producer.get('action') != 'inherit' or producer.get('result', {}).get('status') != 'passed'
                    or producer['result'].get('complete') is not True or not producer['result'].get('artifacts')):
                metadata['blocked'] = True
                metadata['missingOrFailed'] = [*metadata['missingOrFailed'],
                    key + ': container changed but its original producer is unavailable']
                continue
        decisions[key] = {'action': 'execute', 'reason': 'current container input changed',
                          'result': previous, 'containerInput': inputs[tag]['probeId'],
                          'previousImage': old_image}
        unit['lane'] = 'container'
        changed.append(key)
    plan['containerInputs'], plan['planningResults'] = inputs, results
    plan['containerProbeIdentity'] = plan['identity']
    if metadata is not None:
        metadata['containerReplanning'] = sorted(changed)
    return changed


def passed(result):
    return (isinstance(result, dict) and result.get('status') == 'passed' and result.get('complete') is True
            and not result.get('filtered') and all(item.get('status') == 'passed' for item in result.get('scenarios', [])))


def source_execution_failures_are_replaced(report, replacements, source_plan, jobs, gate_steps):
    lane_names = {('build' if job['lane'] == 'build' else 'publication' if job['lane'] == 'publication'
                   else job['platform'] + ' / ' + job['group']): job for job in source_plan['jobs']}
    failed_execution = False
    for job in jobs:
        if job.get('status') != 'completed':
            return False
        if job.get('conclusion') == 'success':
            continue
        if job.get('conclusion') == 'skipped' and job.get('steps') == []:
            continue
        if job.get('conclusion') != 'failure':
            return False
        steps = job.get('steps')
        if not isinstance(steps, list) or any(step.get('status') != 'completed' for step in steps):
            return False
        failures = [step.get('name') for step in steps if step.get('conclusion') == 'failure']
        if job['name'] == 'PR validation result':
            if ([step.get('name') for step in steps] != list(gate_steps)
                    or failures != ['Run actions/github-script@v8']
                    or any(step.get('conclusion') != 'success' for step in steps
                           if step.get('name') != 'Run actions/github-script@v8')):
                return False
            continue
        lane = lane_names.get(job['name'])
        if (lane is None or not set(lane['units']).intersection(replacements)
                or failures not in (['Execute necessary units in isolated lane'], ['Execute changed container consumers'])):
            return False
        from engineering.ci.container_revalidation import verify_source_execution_step_graph
        needs_artifacts = any('build' in unit.get('consumes', []) for unit in source_plan.get('units', [])
                              if unit['platform'] + ':' + unit['key'] in lane['units'])
        if not verify_source_execution_step_graph(lane['lane'], steps, needs_artifacts=needs_artifacts):
            return False
        for key in lane['units']:
            original = report.get('results', {}).get(key)
            if (not isinstance(original, dict) or original.get('complete') is not True
                    or (key not in replacements and not passed(original))):
                return False
        failed_execution = True
    return failed_execution


def replaced_source_failures(report, replacements, source_plan, jobs, gate_steps):
    removable = set()
    for key, result in replacements.items():
        previous = report.get('results', {}).get(key)
        if (key.removeprefix('linux:') not in CONSUMERS or not key.startswith('linux:')
                or not passed(result) or not isinstance(previous, dict)
                or previous.get('fingerprint') != result.get('fingerprint')
                or previous.get('environment', {}).get('dockerImage') == result.get('environment', {}).get('dockerImage')):
            raise ValueError('Container replacement lacks a changed input and complete current result')
        removable.add(key)
        for requirement in report.get('validationRequirements', []):
            for ref in requirement['tests']:
                if ref['platform'] + ':' + ref['file'] != key:
                    continue
                scenarios = [scenario for scenario in previous.get('scenarios', []) if scenario['name'] == ref['name']]
                status = scenarios[0]['status'] if len(scenarios) == 1 else 'missing-or-ambiguous'
                removable.add(f"{ref['file']}: {ref['name']} ({status})")
    if source_execution_failures_are_replaced(report, replacements, source_plan, jobs, gate_steps):
        removable.add('workflow jobs')
    return [failure for failure in report.get('missingOrFailed', []) if failure not in removable]


def validate_plan(plan, decisions, results=None):
    units = {unit['platform'] + ':' + unit['key']: unit for unit in plan['units']}
    if (len(units) != len(plan['units']) or set(decisions) != set(units) | ({'__revalidation'} if '__revalidation' in decisions else set())
            or any(not isinstance(decision, dict) or decision.get('action') not in ('execute', 'inherit', 'retain', 'planned')
                   for key, decision in decisions.items() if key != '__revalidation')):
        raise ValueError('Container dispatch has a missing, duplicate or unknown execution decision')
    probes = [unit for unit in plan['units'] if unit.get('command', [])[:2] == ['docker', 'pull']]
    expected = {'linux:' + unit['key'] for unit in probes}
    if {key for key, decision in decisions.items() if key != '__revalidation' and decision['action'] == 'planned'} != expected:
        raise ValueError('Planned execution is reserved for exact registered container probes')
    if (set(plan.get('planningResults', {})) != expected
            or set(plan.get('containerInputs', {})) != {unit['command'][2] for unit in probes}):
        raise ValueError('Container plan has a missing or extra input qualification')
    identity = plan.get('containerProbeIdentity', plan['identity'])
    if (expected and (not isinstance(identity, dict) or set(identity) != set(plan['identity'])
            or any(identity.get(key) != value for key, value in plan['identity'].items() if key != 'attempt')
            or type(identity.get('attempt')) is not int
            or not 1 <= identity['attempt'] <= plan['identity']['attempt'])):
        raise ValueError('Planning container probe belongs to another source or attempt')
    for unit in probes:
        key, tag = 'linux:' + unit['key'], unit['command'][2]
        proof, result = plan['containerInputs'][tag], plan['planningResults'][key]
        validate_input(proof, identity, plan['selection'], unit)
        if (unit.get('conditions', {}).get('protocol') != 11 or unit['conditions'].get('command') != unit['command']
                or checksum({'inputs': unit['inputs'], 'conditions': unit['conditions']}) != unit['fingerprint']
                or decisions[key].get('action') != 'planned' or decisions[key].get('result') != result
                or not passed(result) or result.get('execution') != 'executed' or result.get('started') is not True
                or result.get('source') != identity or result.get('fingerprint') != unit['fingerprint']
                or result.get('environment') != proof['environment']
                or not runtime_image_matches(proof, result.get('runtimeImage'))
                or any(result.get(field) != proof[field] for field in ('image', 'reference', 'probeId'))
                or not isinstance(result.get('actualStartedAt'), str)
                or type(result.get('durationSeconds')) not in (float, int) or result['durationSeconds'] < 0):
            raise ValueError('Container planning result is incomplete or differs from its input proof')
        datetime.fromisoformat(result['actualStartedAt'])
        if results is not None and results.get(key) != result:
            raise ValueError('Final container probe differs from its actual planning receipt')
    changed = []
    for unit in plan['units']:
        tag = CONSUMERS.get(unit['key']) if unit['platform'] == 'linux' else None
        if tag is None:
            continue
        if tag not in plan.get('containerInputs', {}):
            raise ValueError('Container consumer has no current frozen input')
        key, proof = 'linux:' + unit['key'], plan['containerInputs'][tag]
        decision = decisions[key]
        if decision.get('containerInput') is not None:
            if (decision.get('action') != 'execute' or unit['lane'] != 'container'
                    or unit.get('conditions', {}).get('command') != unit['command']
                    or checksum({'inputs': unit['inputs'], 'conditions': unit['conditions']}) != unit['fingerprint']
                    or decision['containerInput'] != proof['probeId']
                    or decision.get('previousImage') != decision.get('result', {}).get('environment', {}).get('dockerImage')
                    or not image_id(decision['previousImage']) or decision['previousImage'] == proof['image']):
                raise ValueError('Consumer execution has no exact changed-container authorization')
            changed.append(key)
            if results is not None:
                current = results.get(key)
                if current is not None:
                    if (current.get('execution') != 'executed' or current.get('source') != plan['identity']
                            or current.get('containerInput') != proof):
                        raise ValueError('Changed container consumer did not execute its frozen input')
                    preparing_failed = (current.get('started') is False and current.get('complete') is False
                        and current.get('status') == 'incomplete' and isinstance(current.get('materializationError'), dict))
                    if not preparing_failed and (not environments_equal(current.get('environment'), {
                            **decision['result']['environment'], 'dockerImage': proof['image']})
                            or not runtime_image_matches(proof, current.get('runtimeImage'))):
                        raise ValueError('Changed container consumer did not execute its frozen input')
        elif unit.get('lane') == 'container':
            raise ValueError('Container lane contains an unauthorized consumer')
    metadata = decisions.get('__revalidation')
    if metadata is not None:
        if metadata.get('containerReplanning') != sorted(changed):
            raise ValueError('Metadata container replacement set differs from its exact decisions')
        if any(decision.get('action') == 'execute' and key not in changed
               for key, decision in decisions.items() if key != '__revalidation'):
            raise ValueError('Container change authorized unrelated execution')
    return changed


if __name__ == '__main__':
    import argparse
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('direct',))
    parser.add_argument('files', type=json.loads)
    args = parser.parse_args()
    if not isinstance(args.files, list) or any(not isinstance(file, str) for file in args.files):
        raise ValueError('Direct CI selection must be an explicit list of test files')
    head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    if os.getenv('ICODE_TEST_SOURCE_SHA', head) != head:
        raise ValueError('Direct CI container selection differs from the checked-out source')
    identity = {'repository': os.getenv('GITHUB_REPOSITORY', 'local'), 'pr': 0, 'head': head, 'base': head,
                'run': os.getenv('GITHUB_RUN_ID', 'local-direct'),
                'attempt': int(os.getenv('GITHUB_RUN_ATTEMPT', '1')), 'validation': checksum([])}
    selection = checksum({'mode': 'direct', 'source': identity, 'files': sorted(set(args.files))})
    from engineering.testing.ci_evidence import runtime_environment
    inputs, results = {}, {}
    for tag in sorted({CONSUMERS[file] for file in args.files if file in CONSUMERS}):
        unit = {'platform': 'linux', 'key': 'check:docker pull ' + tag, 'command': ['docker', 'pull', tag],
                'inputs': {}, 'conditions': {'protocol': 11, 'mode': 'direct', 'selection': selection, 'tag': tag}}
        unit['fingerprint'] = checksum({'inputs': unit['inputs'], 'conditions': unit['conditions']})
        proof, result = resolve_input(identity, selection, unit, runtime_environment())
        inputs[tag], results[proof['unit']] = proof, result
    print(json.dumps({'inputs': inputs, 'results': results}))
