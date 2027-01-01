"""Thin native iCode launcher; benchmarks own environment setup and verification.

Run it as a module of the plugin package, from the directory that holds the
plugin folder, with the Python environment iCode is installed in:
``python -m brief.scripts.brief.implementation``.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from importlib.resources import files
from pathlib import Path

from ..adapters.session.storage import Artifacts
from .provenance import dump


def prepare(config_directory: Path) -> Path:
    """Add an opt-in profile without changing models, prompts or host defaults."""
    import yaml

    agent = yaml.safe_load(files("chrys").joinpath("service/profiles/agents/builtins/Code.yaml").read_text())
    agent.update(name="BriefEval", id="c0de05003401")
    agent["extensions"] = list(dict.fromkeys([*agent.get("extensions", []), "brief"]))
    path = config_directory / "agents/BriefEval.yaml"
    if path.exists():
        raise FileExistsError("BriefEval profile already exists; it was not overwritten")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    Artifacts.write_text(path, yaml.safe_dump(agent, allow_unicode=True, sort_keys=False))
    return path


def _foreign_config_directory(config_directory: Path) -> str | None:
    """Why a run cannot use *config_directory*, or None when it is the directory iCode reads.

    iCode takes its configuration directory from the platform alone: no option or
    environment variable moves it, so a profile prepared elsewhere is never loaded.
    """
    from chrys.foundation.platform import get_platform

    given, native = config_directory.expanduser().resolve(), get_platform().config_dir.resolve()
    if given == native:
        return None
    return (
        f"--config-dir {given} is not the directory iCode reads ({native}), and iCode has no option "
        "to change it. Prepare BriefEval in that directory, or leave --config-dir out of the run"
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--config-dir",
        type=Path,
        help="Native iCode configuration directory; models stay host-owned. iCode cannot be pointed at "
        "another directory, so a run accepts only the one iCode itself uses",
    )
    parser.add_argument(
        "--prepare-only",
        action="store_true",
        help="Create only the BriefEval agent profile",
    )
    parser.add_argument("--task", type=Path, help="Original issue report file")
    parser.add_argument("--cwd", type=Path, help="Prepared task workspace")
    parser.add_argument("--model", help="Existing iCode model profile name or ID")
    parser.add_argument("--agent", default="BriefEval")
    parser.add_argument("--icode", help="Native icode executable (defaults to the current environment)")
    args = parser.parse_args(argv)
    if args.prepare_only:
        if args.config_dir is None:
            parser.error("--prepare-only requires --config-dir")
        try:
            path = prepare(args.config_dir.expanduser().resolve())
        except FileExistsError as exc:
            parser.error(str(exc))
        sys.stdout.write(dump({"profile": str(path), "model_calls": 0}) + "\n")
        return 0
    if not all((args.task, args.cwd, args.model)):
        parser.error("running requires --task, --cwd and --model; prepare BriefEval first")
    task, cwd = args.task.expanduser().resolve(), args.cwd.expanduser().resolve()
    if not task.is_file() or not cwd.is_dir():
        parser.error("--task must be a file and --cwd an existing directory")
    sibling = Path(sys.executable).parent / "icode"
    executable = args.icode or (str(sibling) if sibling.is_file() else shutil.which("icode"))
    if not executable:
        parser.error("Native icode executable not found; specify --icode")
    command = [
        executable,
        "run",
        "-a",
        args.agent,
        "-m",
        args.model,
        "-t",
        str(task),
        "-C",
        str(cwd),
        "--json",
    ]
    if args.config_dir is not None and (problem := _foreign_config_directory(args.config_dir)):
        parser.error(problem)
    env = os.environ.copy()
    # Preserve native stdout, stderr, exit status, prompts, retries and budgets.
    # No private host assembly, exploration gate, handoff or extra finishing turn.
    try:
        return subprocess.run(command, env=env, check=False).returncode  # noqa: S603 -- explicit argv, no shell
    except OSError as exc:
        sys.stderr.write(f"Could not launch native iCode ({type(exc).__name__})\n")
        return 1
