# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A tool install resolves only the wheel's requirements, without the project's uv.lock."""

from __future__ import annotations

import subprocess
import tomllib

from packaging.requirements import Requirement

from tests.support.ci import CI_LINUX_ONLY
from tests.support.paths import REPO_ROOT


@CI_LINUX_ONLY
def test_project_pins_every_locked_runtime_dependency() -> None:
    # Let uv follow extras and compose markers across all platforms. A scan of
    # installed packages would miss Windows dependencies on the Linux CI job.
    exported = subprocess.run(
        [
            "uv",
            "export",
            "--locked",
            "--offline",
            "--no-default-groups",
            "--no-emit-project",
            "--no-hashes",
            "--no-header",
            "--no-annotate",
        ],
        cwd=REPO_ROOT,
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        text=True,
    )
    locked = {Requirement(line) for line in exported.stdout.splitlines() if line}
    project = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    declared = set()
    for item in project["dependencies"]:
        requirement = Requirement(item)
        # uv exports the dependencies activated by extras as separate lines.
        requirement.extras.clear()
        declared.add(requirement)

    assert declared == locked
