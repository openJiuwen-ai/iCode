# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The pure policy vocabulary does not permit loading a sandbox engine."""

from pathlib import Path

import pytest

from .test_supervisor import _boundary_violations


def test_boundary_allows_only_the_pure_contract_discriminator_and_diagnostic(tmp_path: Path) -> None:
    options = tmp_path / "foundation" / "sandbox" / "options.py"
    options.parent.mkdir(parents=True)
    options.write_text(
        "def parse_options(backend):\n"
        "    if backend != 'jiuwenbox':\n"
        "        raise SandboxError('unknown_backend')\n"
        "    raise SandboxError('invalid_options: unknown jiuwenbox option')\n",
        encoding="utf-8",
    )
    allowed = tmp_path / "service" / "sandbox" / "supervisor.py"
    assert _boundary_violations(tmp_path, allowed_file=allowed) == []


@pytest.mark.parametrize(
    "snippet",
    [
        "import jiuwenbox",
        "from jiuwenbox import server",
        "def load():\n    import jiuwenbox.server",
        "importlib.import_module('jiuwenbox')",
        "__import__('jiuwenbox')",
        "ROOT = '~/.jiuwenbox'",
        "def load():\n    return importlib.import_module('jiuwenbox')",
    ],
)
def test_contract_schema_exception_does_not_allow_engine_dependencies(tmp_path: Path, snippet: str) -> None:
    options = tmp_path / "foundation" / "sandbox" / "options.py"
    options.parent.mkdir(parents=True)
    options.write_text(snippet + "\n", encoding="utf-8")
    allowed = tmp_path / "service" / "sandbox" / "supervisor.py"
    violations = _boundary_violations(tmp_path, allowed_file=allowed)
    assert len(violations) == 1
    assert violations[0].startswith("foundation/sandbox/options.py:")
    assert ":jiuwenbox-" in violations[0]


def test_contract_discriminator_exception_does_not_apply_to_other_files(tmp_path: Path) -> None:
    other = tmp_path / "other.py"
    other.write_text("if backend == 'jiuwenbox':\n    pass\n", encoding="utf-8")
    allowed = tmp_path / "service" / "sandbox" / "supervisor.py"
    assert _boundary_violations(tmp_path, allowed_file=allowed) == ["other.py:1:jiuwenbox-string:in_function=False"]
