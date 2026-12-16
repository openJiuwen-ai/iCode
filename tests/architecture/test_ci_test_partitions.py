# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Each platform runs its applicable test inventory and required gates."""

from __future__ import annotations

import shlex
from collections import Counter
from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]


def _shards(jobs: dict, platform: str) -> list[dict]:
    shards = [jobs[f"test_{platform}"]]
    if platform in ("macos", "windows"):
        shards.append(jobs[f"test_{platform}_core"])
    return shards


@pytest.mark.parametrize("platform", ["linux", "macos", "windows"])
def test_platform_shards_cover_every_test_module_once(platform: str) -> None:
    jobs = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))["jobs"]
    inventory = {
        path.relative_to(REPO_ROOT)
        for path in (REPO_ROOT / "tests").rglob("*.py")
        if path.name.startswith("test_") or path.name.endswith("_test.py")
    }
    expected = {path for path in inventory if not path.is_relative_to("tests/architecture")}
    if platform == "macos":
        expected = {path for path in expected if not path.is_relative_to("tests/service/sandbox")}
        expected.remove(Path("tests/foundation/sandbox/test_syscall_filter.py"))
    rows = [row for job in _shards(jobs, platform) for row in job["strategy"]["matrix"]["include"]]
    selected: Counter[Path] = Counter()
    individual = []
    for row in rows:
        if platform != "windows":
            assert row["os"] == platform
        args = shlex.split(row["pytest_args"])
        individual.extend(arg for arg in args if "::" in arg)
        roots = [Path(arg) for arg in args if not arg.startswith("-") and "::" not in arg]
        ignored = [Path(arg.removeprefix("--ignore=")) for arg in args if arg.startswith("--ignore=")]
        assert all(not arg.startswith("-") or arg.startswith("--ignore=") for arg in args), args
        assert roots and all((REPO_ROOT / root).is_dir() for root in roots)
        selected.update(
            path
            for path in inventory
            if any(path.is_relative_to(root) for root in roots)
            and not any(path.is_relative_to(ignore) for ignore in ignored)
        )
    assert sorted(individual) == (
        [
            "tests/service/sandbox/test_backend.py::test_non_linux_does_not_open_a_connection",
            "tests/service/sandbox/test_supervisor.py::test_non_linux_does_not_spawn_the_launcher",
        ]
        if platform == "macos"
        else []
    )
    assert set(selected) == expected, {"missing": expected - selected.keys(), "extra": selected.keys() - expected}
    assert all(count == 1 for count in selected.values()), [path for path, count in selected.items() if count != 1]


@pytest.mark.parametrize("platform", ["linux", "macos", "windows"])
def test_required_platform_gate_includes_every_shard(platform: str) -> None:
    jobs = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))["jobs"]
    gate = jobs[f"test_{platform}_gate"]
    shard_job = f"test_{platform}"
    assert gate["if"] == "always()"
    required = {shard_job, "architecture"}
    if platform != "linux":
        required.update({f"{shard_job}_core", "build"})
    assert set(gate["needs"]) == required
    assert gate["name"] == f"Test ({platform})"
    step = gate["steps"][0]
    assert set(step["env"].values()) == {f"${{{{ needs.{job}.result }}}}" for job in required}
    for variable in step["env"]:
        assert f'test "${variable}" = "success"' in step["run"]


@pytest.mark.parametrize("platform", ["linux", "macos", "windows"])
def test_typecheck_remains_enabled_for_unrecognized_core_labels(platform: str) -> None:
    jobs = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))["jobs"]
    shards = _shards(jobs, platform)
    steps = shards[0]["steps"]
    assert all(job["steps"] == steps for job in shards)
    step = next(step for step in steps if step.get("name") == "Typecheck (ty)")
    # A status function prevents the implicit success() gate from suppressing
    # type diagnostics after pytest fails, while respecting cancellation.
    assert step["if"] == "${{ !cancelled() && !endsWith(matrix.label, '/tui') && !matrix.skip_typecheck }}"
    test_step = next(step for step in steps if step.get("name") == "Run tests")
    assert steps.index(test_step) < steps.index(step)
    assert not step.get("continue-on-error", False)
    rows = [row for job in shards for row in job["strategy"]["matrix"]["include"]]
    # Opting out is an explicit boolean per row; a quoted "false" would be truthy
    # in the workflow expression, and a core shard without the key typechecks.
    assert all(isinstance(row.get("skip_typecheck", False), bool) for row in rows)
    labels = [row["label"] for row in rows if not row["label"].endswith("/tui") and not row.get("skip_typecheck")]
    assert step["run"] == "uv run ty check --error-on-warning src/chrys"
    assert len(labels) == 1


@pytest.mark.parametrize("platform", ["macos", "windows"])
def test_only_core_waits_for_and_installs_the_linux_wheel(platform: str) -> None:
    jobs = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))["jobs"]
    parallel, core = _shards(jobs, platform)
    assert "needs" not in parallel
    assert core["needs"] == "build"
    assert core["if"] == "${{ !cancelled() }}"
    [row] = core["strategy"]["matrix"]["include"]
    assert row["label"] == f"{platform}/core"
    download = next(step for step in core["steps"] if step.get("id") == "wheel")
    assert download["uses"].startswith("actions/download-artifact@")
    assert download["with"]["name"] == "dist"
    assert f"matrix.label == '{platform}/core'" in download["if"]
    install = next(step for step in core["steps"] if "check_wheel.py" in step.get("run", ""))
    assert "steps.wheel.outcome == 'success'" in install["if"]
    assert install["run"] == "python scripts/check_wheel.py dist/icode_tui-*.whl"


def test_lint_and_format_include_sources() -> None:
    jobs = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))["jobs"]
    commands = [step.get("run", "") for job in jobs.values() for step in job.get("steps", [])]
    for tool in ("ruff check", "ruff format"):
        selected = [command for command in commands if tool in command]
        assert selected
        assert all("src/" in command.split() for command in selected)
