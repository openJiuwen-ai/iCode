#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import hashlib
import json
from pathlib import Path
import sys
from time import process_time

LIMIT = 32 * 1024 * 1024
REASON_INLINE_BYTES = 16 * 1024 * 1024
MAX_REASON_ROWS = 160_000
MAX_REASON_PATH_ENTRIES = 750_000
MAX_DEPTH = 64
MAX_NODES = 1_000_000
MAX_REFERENCES = 100_000
MAX_FILES = 250_000
MAX_MANIFESTS = 4_096
MAX_MANIFEST_ENTRIES = 500_000
MAX_STATE_HASH_BYTES = 32 * 1024 * 1024
MAX_DECODE_CPU_SECONDS = 10
FINGERPRINT_VERSION = 2
CATALOG = 'inputCatalog'


class _InputManifest(dict):

    __slots__ = ('_digest', '_states')

    def __init__(self, inputs):
        super().__init__(inputs)
        content = json.dumps(self, sort_keys=True, separators=(',', ':')).encode()
        self._digest = hashlib.sha256(content).hexdigest()
        self._states = {}

    def __eq__(self, other):
        if isinstance(other, _InputManifest):
            return self._digest == other._digest
        return super().__eq__(other)

    def __ne__(self, other):
        equal = self.__eq__(other)
        return NotImplemented if equal is NotImplemented else not equal

    def state_digest(self, conditions):
        key = json.dumps(conditions, sort_keys=True, separators=(',', ':'))
        if key not in self._states:
            self._states[key] = _state_digest(self._digest, conditions)
        return self._states[key]

    def _readonly(self, *args, **kwargs):
        raise TypeError('Decoded input manifests are read-only; copy before editing')

    __setitem__ = __delitem__ = clear = pop = popitem = setdefault = update = __ior__ = _readonly

    def __copy__(self):
        return self

    def __deepcopy__(self, memo):
        return self


def _json_size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode())


def _manifest_digest(inputs):
    digest, size = hashlib.sha256(), 0
    for chunk in json.JSONEncoder(sort_keys=True, separators=(',', ':')).iterencode(inputs):
        content = chunk.encode()
        size += len(content)
        if size > LIMIT:
            raise ValueError('Serialized fingerprint input exceeds limit')
        digest.update(content)
    return digest.hexdigest()


def manifest_digest(inputs):
    return inputs._digest if isinstance(inputs, _InputManifest) else _manifest_digest(inputs)


def input_manifest(inputs):
    if not isinstance(inputs, dict) or not all(isinstance(path, str) and (value is None or isinstance(value, str))
                                             for path, value in inputs.items()):
        raise ValueError('Malformed input manifest')
    return inputs if isinstance(inputs, _InputManifest) else _InputManifest(inputs)


def _state_digest(inputs_ref, conditions):
    return _manifest_digest({'fingerprintVersion': FINGERPRINT_VERSION, 'kind': 'execution',
                             'inputsRef': inputs_ref, 'conditions': conditions})


def input_state_digest(state):
    if isinstance(state, dict) and set(state) == {'inputs', 'conditions'}:
        if not isinstance(state['inputs'], dict) or not isinstance(state['conditions'], dict):
            raise ValueError('Malformed execution input state')
        if isinstance(state['inputs'], _InputManifest):
            return state['inputs'].state_digest(state['conditions'])
        return _state_digest(manifest_digest(state['inputs']), state['conditions'])
    return _manifest_digest(state)


def _reason_pattern_key(pattern):
    if not isinstance(pattern, dict) or not {'kind', 'detail'} <= pattern.keys() <= {'kind', 'detail', 'revision', 'path', 'via'}:
        raise ValueError('Malformed selection reason pattern')
    if not isinstance(pattern['kind'], str) or not pattern['kind'] or not isinstance(pattern['detail'], str):
        raise ValueError('Invalid selection reason text')
    if 'revision' in pattern and not isinstance(pattern['revision'], str):
        raise ValueError('Invalid selection reason revision')
    path = pattern.get('path', pattern.get('via', []))
    if ('via' in pattern and 'path' in pattern) or not isinstance(path, list) or not all(isinstance(p, str) for p in path):
        raise ValueError('Invalid selection reason path')
    return (pattern['kind'], pattern['detail'], pattern.get('revision'), 'path' in pattern, 'via' in pattern, tuple(path))


def _inline_reasons(reasons):
    size = 0
    for items in reasons.values():
        for reason in items:
            size += _json_size(reason)
            if size > REASON_INLINE_BYTES:
                return False
    return True


def _pack_reasons(reasons):
    if not isinstance(reasons, dict) or not all(isinstance(items, list) for items in reasons.values()):
        raise ValueError('Expected expanded selection reasons')
    if _inline_reasons(reasons):
        return reasons

    files, patterns, by_test = {}, {}, {}
    for test in sorted(reasons):
        rows = []
        for reason in reasons[test]:
            if not isinstance(reason, dict) or not isinstance(reason.get('changed'), str) or 'via' in reason:
                raise ValueError('Malformed selection reason')
            pattern = reason.copy()
            changed = pattern.pop('changed')
            path = pattern.get('path')
            if isinstance(path, list) and len(path) >= 2 and path[0] == changed and path[-1] == test:
                pattern['via'] = pattern.pop('path')[1:-1]
            key = _reason_pattern_key(pattern)
            if key not in patterns:
                patterns[key] = (len(patterns), pattern)
            rows.append([files.setdefault(changed, len(files)), patterns[key][0]])
        by_test[test] = rows
    return {'version': 1, 'files': list(files), 'patterns': [p for _, p in patterns.values()], 'byTest': by_test}


def _unpack_reasons(catalog, budget):
    if (not isinstance(catalog, dict) or set(catalog) != {'version', 'files', 'patterns', 'byTest'}
            or type(catalog['version']) is not int or catalog['version'] != 1
            or not isinstance(catalog['files'], list) or not isinstance(catalog['patterns'], list)
            or not isinstance(catalog['byTest'], dict)):
        raise ValueError('Malformed selection reason catalog')
    files, patterns = catalog['files'], catalog['patterns']
    if not all(isinstance(p, str) for p in files) or len(set(files)) != len(files):
        raise ValueError('Invalid selection reason files')
    if len({_reason_pattern_key(p) for p in patterns}) != len(patterns):
        raise ValueError('Duplicate selection reason pattern')
    result = {}
    for test, rows in catalog['byTest'].items():
        if not isinstance(rows, list) or not isinstance(test, str):
            raise ValueError('Invalid selection reason rows')
        items = []
        for row in rows:
            if (not isinstance(row, list) or len(row) != 2 or type(row[0]) is not int or type(row[1]) is not int
                    or not 0 <= row[0] < len(files) or not 0 <= row[1] < len(patterns)):
                raise ValueError('Invalid selection reason reference')
            changed, pattern = files[row[0]], patterns[row[1]]
            budget['rows'] -= 1
            budget['paths'] -= len(pattern['via']) + 2 if 'via' in pattern else len(pattern.get('path', []))
            if budget['rows'] < 0 or budget['paths'] < 0:
                raise ValueError('Selection reason expansion limit exceeded')
            reason = dict(pattern, changed=changed)
            if 'via' in reason:
                reason['path'] = [changed, *reason.pop('via'), test]
            elif 'path' in reason:
                reason['path'] = list(reason['path'])
            items.append(reason)
        result[test] = items
    return result


def plan_digest(plan):
    require_fingerprint_version(plan)

    def visit(value):
        if isinstance(value, list):
            return [visit(item) for item in value]
        if not isinstance(value, dict):
            return value
        if 'inputsRef' in value or CATALOG in value:
            raise ValueError('Plan fingerprint requires verified decoded inputs')
        if 'inputs' in value and 'conditions' in value:
            state = input_state_digest({'inputs': value['inputs'], 'conditions': value['conditions']})
            if 'fingerprint' in value and value['fingerprint'] != state:
                raise ValueError('Task fingerprint differs from its inputs and conditions')
            if 'inputStateFingerprint' in value:
                raise ValueError('Reserved input state fingerprint field')
            return {**{key: visit(item) for key, item in value.items() if key not in ('inputs', 'conditions')},
                    'inputStateFingerprint': state}
        return {key: visit(item) for key, item in value.items()}

    metadata = {key: value for key, value in plan.items() if key != 'planId'}
    if 'reasons' in metadata:
        metadata['reasons'] = _pack_reasons(metadata['reasons'])
    return _manifest_digest({'fingerprintVersion': FINGERPRINT_VERSION, 'kind': 'plan', 'plan': visit(metadata)})


def require_fingerprint_version(document):
    if type(document.get('fingerprintVersion')) is not int or document['fingerprintVersion'] != FINGERPRINT_VERSION:
        raise ValueError('Fingerprint version mismatch; a current plan is required')


def encode(document):
    files, file_ids, manifests, seen = [], {}, {}, {}

    def visit(value):
        if isinstance(value, list):
            return [visit(item) for item in value]
        if not isinstance(value, dict):
            return value
        if CATALOG in value or 'inputsRef' in value:
            raise ValueError('Input catalog encoding requires an expanded document')
        output = {}
        for key, item in value.items():
            if key == 'reasons' and 'fingerprintVersion' in value and 'units' in value:
                output[key] = _pack_reasons(item)
            elif key == 'inputs' and 'conditions' in value and isinstance(item, dict) and (isinstance(item, _InputManifest) or all(isinstance(p, str) and (h is None or isinstance(h, str)) for p, h in item.items())):
                if id(item) not in seen:
                    seen[id(item)] = (item, manifest_digest(item))
                ref = seen[id(item)][1]
                if ref not in manifests:
                    indexes = []
                    for path, fingerprint in sorted(item.items()):
                        pair = (path, fingerprint)
                        if pair not in file_ids:
                            file_ids[pair] = len(files)
                            files.append(list(pair))
                        indexes.append(file_ids[pair])
                    manifests[ref] = indexes
                output['inputsRef'] = ref
            else:
                output[key] = visit(item)
        return output

    output = visit(document)
    if manifests:
        catalog = {'version': 1, 'files': files, 'manifests': manifests}
        if isinstance(output, list):
            output = {'inputList': output}
            catalog['rootType'] = 'array'
        output[CATALOG] = catalog
    return output


def decode(document):
    started_cpu = process_time()

    def check_cpu():
        if process_time() - started_cpu > MAX_DECODE_CPU_SECONDS:
            raise ValueError('Evidence verification CPU budget exceeded')

    if isinstance(document, dict) and 'fingerprintVersion' in document:
        require_fingerprint_version(document)
    catalog = document.get(CATALOG) if isinstance(document, dict) else None
    manifests = {}
    nodes = 0
    stack = [(iter((document,)), 0)]
    while stack:
        iterator, depth = stack[-1]
        try:
            value = next(iterator)
        except StopIteration:
            stack.pop()
            continue
        nodes += 1
        if isinstance(value, dict):
            nodes += len(value)
        if nodes > MAX_NODES:
            raise ValueError('Evidence node limit exceeded')
        if depth > MAX_DEPTH:
            raise ValueError('Evidence depth limit exceeded')
        if isinstance(value, (dict, list)):
            stack.append((iter(value.values() if isinstance(value, dict) else value), depth + 1))
    if _json_size(document) > LIMIT:
        raise ValueError('Oversized evidence')

    unique_entries = 0

    def register(inputs):
        nonlocal unique_entries
        check_cpu()
        ref = manifest_digest(inputs)
        if ref not in manifests:
            unique_entries += len(inputs)
            if unique_entries > MAX_MANIFEST_ENTRIES:
                raise ValueError('Input manifest entry limit exceeded')
            if len(manifests) >= MAX_MANIFESTS:
                raise ValueError('Input manifest count limit exceeded')
            manifests[ref] = inputs
        return manifests[ref]

    if isinstance(document, dict) and CATALOG in document:
        if (not isinstance(catalog, dict) or set(catalog) not in
                ({'version', 'files', 'manifests'}, {'version', 'files', 'manifests', 'rootType'})
                or type(catalog['version']) is not int or catalog['version'] != 1
                or not isinstance(catalog['files'], list) or not isinstance(catalog['manifests'], dict)):
            raise ValueError('Malformed input catalog')
        if 'rootType' in catalog and (catalog['rootType'] != 'array'
                or set(document) != {CATALOG, 'inputList'} or not isinstance(document['inputList'], list)):
            raise ValueError('Malformed input catalog array')
        files = catalog['files']
        if len(files) > MAX_FILES:
            raise ValueError('Input file count limit exceeded')
        if len(catalog['manifests']) > MAX_MANIFESTS:
            raise ValueError('Input manifest count limit exceeded')
        if any(not isinstance(pair, list) or len(pair) != 2
               or not isinstance(pair[0], str) or (pair[1] is not None and not isinstance(pair[1], str)) for pair in files):
            raise ValueError('Malformed input file entry')
        if len({tuple(pair) for pair in files}) != len(files):
            raise ValueError('Duplicate input file entry')
        declared_entries = 0
        for ref, indexes in catalog['manifests'].items():
            if not isinstance(indexes, list) or any(type(i) is not int or i < 0 or i >= len(files) for i in indexes):
                raise ValueError('Invalid input manifest indexes')
            declared_entries += len(indexes)
            if declared_entries > MAX_MANIFEST_ENTRIES:
                raise ValueError('Input manifest entry limit exceeded')
            inputs = dict(files[i] for i in indexes)
            inputs = _InputManifest(inputs)
            if len(inputs) != len(indexes) or manifest_digest(inputs) != ref:
                raise ValueError('Input manifest digest mismatch or duplicate path')
            register(inputs)

    references = 0
    state_hash_bytes = 0
    state_pairs = set()

    def check_state(inputs, conditions):
        nonlocal state_hash_bytes
        key = json.dumps(conditions, sort_keys=True, separators=(',', ':'))
        pair = (manifest_digest(inputs), key)
        if pair not in state_pairs:
            state_hash_bytes += len(json.dumps({'fingerprintVersion': FINGERPRINT_VERSION, 'kind': 'execution',
                'inputsRef': manifest_digest(inputs), 'conditions': conditions}, sort_keys=True, separators=(',', ':')).encode())
            if state_hash_bytes > MAX_STATE_HASH_BYTES:
                raise ValueError('Input state fingerprint work limit exceeded')
            state_pairs.add(pair)
        check_cpu()


    def check_references(value, root=False, in_conditions=False):
        nonlocal references
        if isinstance(value, list):
            for item in value:
                check_references(item, in_conditions=in_conditions)
            return
        if not isinstance(value, dict):
            return
        if CATALOG in value and not root:
            raise ValueError('Nested input catalog')
        for key, item in value.items():
            if key == CATALOG:
                continue
            if key == 'inputsRef':
                if in_conditions:
                    raise ValueError('Input manifest reference inside conditions')
                if not isinstance(item, str) or item not in manifests or 'inputs' in value:
                    raise ValueError('Missing or ambiguous input manifest reference')
                references += 1
                if references > MAX_REFERENCES:
                    raise ValueError('Input reference limit exceeded')
            else:
                check_references(item, in_conditions=in_conditions or key == 'conditions')

    check_references(document, root=True)
    reason_budget = {'rows': MAX_REASON_ROWS, 'paths': MAX_REASON_PATH_ENTRIES}

    def visit(value):
        if isinstance(value, list):
            return [visit(item) for item in value]
        if not isinstance(value, dict):
            return value
        output = {}
        for key, item in value.items():
            if key == CATALOG:
                continue
            if key == 'reasons' and 'fingerprintVersion' in value and 'units' in value:
                if not isinstance(item, dict):
                    raise ValueError('Malformed selection reasons')
                output[key] = visit(item) if all(isinstance(rows, list) for rows in item.values()) else _unpack_reasons(item, reason_budget)
            elif key == 'inputsRef':
                output['inputs'] = manifests[item]
            elif key == 'inputs' and 'conditions' in value and isinstance(item, dict) and all(
                    isinstance(p, str) and (h is None or isinstance(h, str)) for p, h in item.items()):
                output[key] = register(_InputManifest(item))
            else:
                output[key] = visit(item)
        if isinstance(output.get('inputs'), _InputManifest) and 'conditions' in output:
            check_state(output['inputs'], output['conditions'])
        return output

    output = visit(document)
    check_cpu()
    return output['inputList'] if catalog and catalog.get('rootType') == 'array' else output


def read(path):
    path = Path(path)
    if path.stat().st_size > LIMIT:
        raise ValueError(f'Oversized evidence: {path}')
    return decode(json.loads(path.read_text(encoding='utf-8')))


def _write_expanded(document):
    chunks, size = [], 0
    for chunk in json.JSONEncoder(ensure_ascii=False).iterencode(document):
        size += len(chunk.encode())
        if size > LIMIT:
            raise ValueError('Expanded diagnostic output exceeds limit')
        chunks.append(chunk)
    sys.stdout.write(''.join(chunks))


def main():
    if sys.argv[1] == 'catalog-files':
        json.dump(encode({path: read(path) for path in sys.argv[2:]}), sys.stdout, ensure_ascii=False, separators=(',', ':'))
    elif sys.argv[1] == 'decode-files':
        _write_expanded({path: read(path) for path in sys.argv[2:]})
    elif sys.argv[1] in ('encode', 'normalize'):
        value = sys.stdin.buffer.read(LIMIT + 1)
        if len(value) > LIMIT:
            raise ValueError('Oversized evidence')
        json.dump(encode(decode(json.loads(value)) if sys.argv[1] == 'normalize' else json.loads(value)), sys.stdout, ensure_ascii=False, indent=2)
    else:
        raise ValueError('Unknown input catalog operation')


if __name__ == '__main__':
    main()
