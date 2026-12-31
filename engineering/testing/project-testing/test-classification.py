#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from engineering.testing.evidence import identity  # noqa: E402
from engineering.testing.scope import rules  # noqa: E402

INTEGRATION_SMOKE_TESTS = frozenset({
    'engineering/tests/integration/release/client-package-layout.test.ts',
    'engineering/tests/integration/release/server-package-layout.test.ts',
    'operations/tests/integration/applications/deployment/host-updater-v3.test.ts',
    'operations/tests/system/applications/deployment/business-ingress.test.ts',
    'framework/tests/system/client/core-handover-platform.test.ts',
    'framework/tests/system/client/linux-client-install.test.ts',
    'framework/tests/system/client/linux-node-supervisor.test.ts',
})

REAL_ENV_ACCEPTANCE_TESTS = frozenset({
    'operations/tests/system/applications/deployment/client-upgrade.test.ts',
    'framework/tests/system/client/windows-client-install.test.ts',
    'framework/tests/system/client/windows-client-multi-instance.test.ts',
    'framework/tests/system/client/windows-client-node-install.test.ts',
    'framework/tests/system/client/windows-client-replacement.test.ts',
    'framework/tests/system/client/macos-client-install.test.ts',
    'engineering/tests/system/release/manual-release-journey.test.ts',
    'operations/tests/system/applications/deployment/manual-server-journey.test.ts',
    'operations/tests/system/applications/deployment/single-host-server-components-e2e.test.ts',
    'operations/tests/system/applications/deployment/product-combination-upgrade.test.ts',
})


def is_reliability_perf(rel_path: str) -> bool:
    return (
        rel_path in identity.CAPACITY_TESTS
        or rel_path.startswith('engineering/tests/integration/performance/')
        or rel_path.startswith('business/tests/integration/performance/')
        or rel_path.startswith('console/tests/integration/capacity/')
        or rel_path.startswith('console/tests/system/capacity/')
    )


def classify_file(root: Path, rel_path: str) -> dict[str, object]:
    if not rel_path or '\x00' in rel_path:
        raise ValueError(f'Invalid repository-relative path: {rel_path!r}')
    rel = Path(rel_path)
    if rel.is_absolute() or '..' in rel.parts or rel_path.startswith(('\\', '/')):
        raise ValueError(f'Path must be repository-relative without traversal: {rel_path!r}')
    resolved_root = root.resolve()
    candidate = (resolved_root / rel).resolve()
    if not candidate.is_relative_to(resolved_root):
        raise ValueError(f'Path escapes repository root: {rel_path!r}')

    if is_reliability_perf(rel_path):
        stage = 'reliability-perf'
    elif rel_path in INTEGRATION_SMOKE_TESTS:
        stage = 'integration-smoke'
    elif (
        rel_path in REAL_ENV_ACCEPTANCE_TESTS
        or rel_path in rules.MANUAL_TESTS
        or (rel_path.startswith('business/tests/e2e/') and not rel_path.endswith('.test.ts'))
    ):
        stage = 'real-env-acceptance'
    else:
        stage = 'dev-gate'

    uses_browser = rel_path in identity.BROWSER_TESTS
    if not uses_browser and rel_path.endswith('.test.ts'):
        if candidate.is_file():
            content = candidate.read_text(encoding='utf-8', errors='ignore')
            uses_browser = bool(identity._PLAYWRIGHT_PATTERN.search(content))

    return {
        'stage': stage,
        'usesBrowser': uses_browser,
        'isCapacity': rel_path in identity.CAPACITY_TESTS,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description='Classify repository test files statically.')
    parser.add_argument('--root', required=True, help='Repository root directory')
    args = parser.parse_args()

    root = Path(args.root).resolve()
    payload = json.loads(sys.stdin.read() or '[]')
    if not isinstance(payload, list) or any(not isinstance(item, str) for item in payload):
        raise SystemExit('Expected JSON array of repository-relative test paths on stdin')

    try:
        result = {path: classify_file(root, path) for path in payload}
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
