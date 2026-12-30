# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

from collections import deque
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from copy import deepcopy
import importlib.util
import json
import multiprocessing
import os
from pathlib import Path
import sys
import tempfile
import time
import traceback

_MODULE_CACHE = {}
_SHARED_GRAPH_CACHE = {}
SHARED_GRAPH_ENV = 'ICODE_SHARED_REPO_GRAPH_FILE'


def _load_module(module_path: str):
    module = _MODULE_CACHE.get(module_path)
    if module is not None:
        return module
    path = Path(module_path).resolve()
    root = str(path.parents[4])
    if root not in sys.path:
        sys.path.insert(0, root)
    spec = importlib.util.spec_from_file_location(f'_parallel_{path.stem}', path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f'Unable to load test module: {module_path}')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _MODULE_CACHE[module_path] = module
    return module


def _run_function(args):
    module_path, name = args
    module = _load_module(module_path)
    started = time.monotonic()
    try:
        getattr(module, name)()
        return name, True, time.monotonic() - started, ''
    except BaseException:
        return name, False, time.monotonic() - started, traceback.format_exc()


def _parse_positive_int_env(env_name: str, default_value: int) -> int:
    raw = os.environ.get(env_name)
    if raw is None or not raw.strip():
        return max(1, default_value)
    try:
        value = int(raw)
    except ValueError as error:
        raise ValueError(f'{env_name} must be a positive integer, got {raw!r}') from error
    if value < 1:
        raise ValueError(f'{env_name} must be >= 1, got {value}')
    return value


def _parse_workers(default_workers: int) -> int:
    return _parse_positive_int_env('ICODE_PY_TEST_WORKERS', default_workers)


def _parse_heavy_workers(default_heavy_workers: int) -> int:
    return _parse_positive_int_env('ICODE_PY_TEST_HEAVY_WORKERS', default_heavy_workers)


def write_shared_repository_graph(root: Path, destination: Path) -> None:
    resolved = Path(root).resolve()
    from engineering.testing.test_scope import graph
    dependencies = graph(resolved)
    payload = {
        'schema': 1,
        'root': str(resolved),
        'dependencies': dict(dependencies),
        'scopes': dependencies.scopes,
        'behavioral': dependencies.behavioral,
        'typeOnly': sorted(dependencies.type_only),
        'artifactInputs': getattr(dependencies, 'artifact_inputs', {}),
    }
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = destination.with_name(f'.{destination.name}.{os.getpid()}.tmp')
    try:
        with tmp_path.open('w', encoding='utf-8') as handle:
            json.dump(payload, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, destination)
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


def _read_shared_repository_graph(root: Path, graph_file: Path):
    resolved = Path(root).resolve()
    payload = json.loads(Path(graph_file).read_text(encoding='utf-8'))
    required_keys = {'schema', 'root', 'dependencies', 'scopes', 'behavioral', 'typeOnly', 'artifactInputs'}
    if not isinstance(payload, dict) or set(payload) != required_keys or payload['schema'] != 1:
        raise ValueError(f'Invalid shared repository graph schema: {graph_file}')
    if payload['root'] != str(resolved):
        raise ValueError(f'Shared repository graph root mismatch: expected {resolved}, got {payload["root"]}')
    if (not isinstance(payload['dependencies'], dict) or not isinstance(payload['behavioral'], dict)
            or not isinstance(payload['typeOnly'], list) or not isinstance(payload['artifactInputs'], dict)):
        raise ValueError(f'Malformed shared repository graph payload: {graph_file}')
    from engineering.testing.test_scope import DependencyGraph
    loaded = DependencyGraph(payload['dependencies'], payload['scopes'], payload['behavioral'], payload['typeOnly'])
    loaded.artifact_inputs = payload['artifactInputs']
    return loaded


def load_shared_repository_graph(root: Path):
    resolved = Path(root).resolve()
    env_file = os.environ.get(SHARED_GRAPH_ENV)
    cache_key = (str(resolved), env_file or '')
    cached = _SHARED_GRAPH_CACHE.get(cache_key)
    if cached is None:
        if env_file:
            cached = _read_shared_repository_graph(resolved, Path(env_file))
        else:
            from engineering.testing.test_scope import graph
            cached = graph(resolved)
        _SHARED_GRAPH_CACHE[cache_key] = cached
    return deepcopy(cached)


def run_parallel(module_path: str, parallel_tests: list[str], *, serial_tests: list[str] = (),
                 default_workers: int = 4, heavy_tests: tuple[str, ...] | list[str] = (),
                 default_heavy_workers: int = 2, share_repository_graph: bool = False) -> None:
    workers = _parse_workers(default_workers)
    heavy_workers = _parse_heavy_workers(default_heavy_workers)
    heavy_set = set(heavy_tests)
    unknown_heavy = sorted(heavy_set - set(parallel_tests))
    if unknown_heavy:
        raise ValueError(f'heavy_tests contains entries not in parallel_tests: {unknown_heavy}')
    heavy_limit = min(heavy_workers, workers)

    started = time.monotonic()
    failures = []
    previous_env = os.environ.get(SHARED_GRAPH_ENV)
    temp_dir = None

    try:
        if share_repository_graph and parallel_tests and workers > 1 and len(parallel_tests) > 1:
            repo_root = Path(module_path).resolve().parents[4]
            if str(repo_root) not in sys.path:
                sys.path.insert(0, str(repo_root))
            temp_dir = tempfile.TemporaryDirectory(prefix='icode-shared-graph-')
            graph_file = Path(temp_dir.name) / 'repository-graph.json'
            write_shared_repository_graph(repo_root, graph_file)
            os.environ[SHARED_GRAPH_ENV] = str(graph_file)

        if serial_tests:
            module = _load_module(module_path)
            for name in serial_tests:
                t0 = time.monotonic()
                try:
                    getattr(module, name)()
                except BaseException:
                    failures.append((name, time.monotonic() - t0, traceback.format_exc()))

        if parallel_tests:
            if workers == 1 or len(parallel_tests) == 1:
                module = _load_module(module_path)
                for name in parallel_tests:
                    t0 = time.monotonic()
                    try:
                        getattr(module, name)()
                    except BaseException:
                        failures.append((name, time.monotonic() - t0, traceback.format_exc()))
            else:
                context = multiprocessing.get_context('spawn')
                pending_heavy = deque(name for name in parallel_tests if name in heavy_set)
                pending_light = deque(name for name in parallel_tests if name not in heavy_set)
                max_workers = min(workers, len(parallel_tests))
                with ProcessPoolExecutor(max_workers=max_workers, mp_context=context) as executor:
                    in_flight = {}
                    running_heavy = 0

                    def refill():
                        nonlocal running_heavy
                        while len(in_flight) < max_workers and pending_heavy and running_heavy < heavy_limit:
                            task_name = pending_heavy.popleft()
                            in_flight[executor.submit(_run_function, (module_path, task_name))] = True
                            running_heavy += 1
                        while len(in_flight) < max_workers and pending_light:
                            task_name = pending_light.popleft()
                            in_flight[executor.submit(_run_function, (module_path, task_name))] = False

                    refill()
                    while in_flight:
                        done, _ = wait(in_flight, return_when=FIRST_COMPLETED)
                        for future in done:
                            is_heavy = in_flight.pop(future)
                            if is_heavy:
                                running_heavy -= 1
                            name, passed, duration, error = future.result()
                            if not passed:
                                failures.append((name, duration, error))
                        refill()
    finally:
        if previous_env is None:
            os.environ.pop(SHARED_GRAPH_ENV, None)
        else:
            os.environ[SHARED_GRAPH_ENV] = previous_env
        if temp_dir is not None:
            temp_dir.cleanup()

    total = len(serial_tests) + len(parallel_tests)
    elapsed = time.monotonic() - started
    if failures:
        for name, duration, error in failures:
            print(f'FAILED {name} ({duration:.2f}s):\n{error}', file=sys.stderr)
        raise SystemExit(1)
    print(f'Passed {total} checks in {elapsed:.1f}s (workers={workers}, heavy_workers={heavy_limit}, serial={len(serial_tests)})')
