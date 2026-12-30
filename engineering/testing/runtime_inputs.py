# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import json
import subprocess
from pathlib import Path

CONSUMERS = 'engineering/testing/artifact-consumers.json'
RUNTIME = 'engineering/architecture/runtime-inputs.json'
ANALYZER = 'engineering/architecture/runtime-dependencies.mjs'
INVENTORY = 'engineering/release/release-components.json'
RECIPE = 'engineering/release/build/package.ts'
COMMON = ['package.json', 'package-lock.json', 'tsconfig.json', RECIPE,
          'engineering/release/build/node-artifact.ts', INVENTORY, CONSUMERS]
PLATFORMS = {'linux', 'windows', 'macos'}


def runtime_edges(tool_root, source_root, dependencies):
    contract = source_root / RUNTIME if (source_root / RUNTIME).is_file() else tool_root / RUNTIME
    result = subprocess.check_output(['node', str(tool_root / ANALYZER), str(source_root), str(contract)],
                                     input=json.dumps(list(dependencies)), text=True, encoding='utf-8')
    return json.loads(result)['edges']


def input_platforms(path):
    if path.endswith('.ps1'):
        return {'windows'}
    if path.endswith('.sh'):
        return {'linux', 'macos'}
    return PLATFORMS


def artifact_component_ids(root, file, export):
    components = json.loads(subprocess.check_output(['node', str(Path(__file__).resolve().parents[2] / ANALYZER),
        str(root), '--export-keys', file, export], text=True, encoding='utf-8'))
    if (not isinstance(components, list) or not components
            or any(not isinstance(component, str) or not component for component in components)
            or len(set(components)) != len(components)):
        raise ValueError('Invalid artifact component membership: ' + file)
    return set(components)


def artifact_closure(dependencies, seeds):
    paths, pending = set(), list(seeds)
    while pending:
        path = pending.pop()
        if path not in paths:
            paths.add(path)
            if path != RECIPE:
                pending.extend(dependencies.get(path, []))
    return paths


def artifact_inputs(root, dependencies):
    file = root / CONSUMERS
    if not file.is_file():
        return {}
    consumers = json.loads(file.read_text())
    inventory = json.loads((root / INVENTORY).read_text())['components']
    result = {}
    for owner, contract in consumers.items():
        if (Path(owner).is_absolute() or '..' in Path(owner).parts or not (root / owner).is_file() or set(contract) != {'componentMap', 'platforms', 'reason'}
                or not contract['reason'] or not contract['componentMap'] or not contract['platforms']
                or not set(contract['platforms']) <= PLATFORMS):
            raise ValueError('Invalid artifact consumer: ' + owner)
        component_map = contract['componentMap']
        if (set(component_map) != {'file', 'export'} or Path(component_map['file']).is_absolute()
                or '..' in Path(component_map['file']).parts):
            raise ValueError('Invalid component map: ' + owner)
        components = artifact_component_ids(root, component_map['file'], component_map['export'])
        if not components <= inventory.keys():
            raise ValueError('Unregistered artifact components: ' + owner)
        seeds = [*COMMON, component_map['file'], *(path for component in components for path in inventory[component]['buildInputs'])]
        paths = artifact_closure(dependencies, seeds)
        for path in sorted(paths):
            if not (root / path).is_file():
                raise ValueError('Missing artifact source input: ' + path)
        result[owner] = {platform: sorted(path for path in paths if platform in input_platforms(path))
                         for platform in contract['platforms']}
    return result


def consumer_inputs(dependencies, paths, platform=None):
    inputs = set()
    for owner, platforms in getattr(dependencies, 'artifact_inputs', {}).items():
        if owner in paths:
            for name, values in platforms.items():
                if platform is None or name == platform:
                    inputs.update(values)
    return inputs
