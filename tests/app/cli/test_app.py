# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for the top-level Chrys CLI dispatcher."""

from __future__ import annotations

import io
import re
import sys
import tarfile
import tomllib

import pytest
import yaml

from chrys import __version__
from chrys.app.cli import app as cli_app
from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import atomic_write_owner_only_text
from tests.support.paths import REPO_ROOT


@pytest.mark.parametrize("command", ["run", "acp"])
@pytest.mark.parametrize(("prefix", "flag"), [([], "-h"), ([], "--help"), (["--sandbox"], "--help")])
def test_standalone_help_skips_runtime_imports(monkeypatch, capsys, command: str, prefix: list[str], flag: str) -> None:
    monkeypatch.setitem(sys.modules, f"chrys.app.cli.{command}", None)
    monkeypatch.setattr(sys, "argv", [APP_COMMAND, *prefix, command, flag])
    with pytest.raises(SystemExit) as exit_info:
        cli_app.main()
    assert exit_info.value.code == 0
    output = capsys.readouterr()
    assert f"{APP_COMMAND} {command}" in output.out
    assert "--agent" in output.out
    assert not output.err


@pytest.mark.parametrize(("command", "option"), [("run", "-a"), ("acp", "--approval")])
def test_help_after_a_missing_option_value_still_reports_the_error(monkeypatch, capsys, command, option) -> None:
    monkeypatch.setattr(sys, "argv", [APP_COMMAND, command, option, "--help"])
    with pytest.raises(SystemExit) as exit_info:
        cli_app.main()
    assert exit_info.value.code == 2
    output = capsys.readouterr()
    assert not output.out
    assert option in output.err


def test_chrys_run_dispatches_to_run_subcommand(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_run_main(argv: list[str]) -> int:
        calls.append(argv)
        return 7

    import chrys.app.cli.run as run_module

    monkeypatch.setattr(run_module, "main", fake_run_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "run", "hello", "--agent", "Code"])

    assert cli_app.main() == 7
    assert calls == [["hello", "--agent", "Code"]]

    monkeypatch.setattr(sys, "argv", ["chrys", "run", "-a", "Code", "--", "--help"])
    assert cli_app.main() == 7
    assert calls[-1] == ["-a", "Code", "--", "--help"]


def test_pyapp_main_exits_with_dispatcher_return_code(monkeypatch) -> None:
    monkeypatch.setattr(cli_app, "main", lambda: 7)

    with pytest.raises(SystemExit) as exc_info:
        cli_app.pyapp_main()

    assert exc_info.value.code == 7


def test_chrys_acp_dispatches_to_acp_subcommand(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_acp_main(argv: list[str]) -> int:
        calls.append(argv)
        return 8

    import chrys.app.cli.acp as acp_module

    monkeypatch.setattr(acp_module, "main", fake_acp_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "acp", "--agent", "Code"])

    assert cli_app.main() == 8
    assert calls == [["--agent", "Code"]]


def test_chrys_serve_dispatches_to_serve_subcommand(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_serve_main(argv: list[str]) -> int:
        calls.append(argv)
        return 9

    import chrys.app.cli.serve as serve_module

    monkeypatch.setattr(serve_module, "main", fake_serve_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "serve", "--host", "0.0.0.0", "--port", "9000"])

    assert cli_app.main() == 9
    assert calls == [["--host", "0.0.0.0", "--port", "9000"]]


@pytest.mark.parametrize(
    ("module_name", "function_name", "singular", "plural"),
    [
        ("chrys.app.cli.profiles", "agents_main", "agent", "agents"),
        ("chrys.app.cli.profiles", "models_main", "model", "models"),
        ("chrys.app.cli.approvals", "main", "approval", "approvals"),
        ("chrys.app.cli.hooks", "main", "hook", "hooks"),
        ("chrys.app.cli.workflow", "main", "workflow", "workflows"),
        ("chrys.app.cli.trajectory", "main", "trajectory", "trajectories"),
    ],
)
def test_noun_commands_accept_singular_and_plural(
    monkeypatch, module_name: str, function_name: str, singular: str, plural: str
) -> None:
    import importlib

    calls: list[list[str]] = []

    def fake_main(argv: list[str]) -> int:
        calls.append(argv)
        return 13

    monkeypatch.setattr(importlib.import_module(module_name), function_name, fake_main)
    for word in (singular, plural):
        monkeypatch.setattr(sys, "argv", ["chrys", word, "list", "--json"])
        assert cli_app.main() == 13

    assert calls == [["list", "--json"], ["list", "--json"]]


def test_chrys_rsi_dispatches_to_rsi_subcommand(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_rsi_main(argv: list[str] | None = None) -> int:
        calls.append(list(argv or []))
        return 14

    import chrys.app.cli.rsi as rsi_module

    monkeypatch.setattr(rsi_module, "main", fake_rsi_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "rsi", "list", "--json"])

    assert cli_app.main() == 14
    assert calls == [["list", "--json"]]


def test_chrys_hidden_tui_subprocess_dispatches_to_tui(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "__tui_subprocess__"])

    assert cli_app.main() == 0
    assert calls == [["chrys"]]


def test_chrys_hidden_tui_subprocess_forwards_session_arg(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "__tui_subprocess__", "--session", "session-1"])

    assert cli_app.main() == 0
    assert calls == [["chrys", "--session", "session-1"]]


def test_chrys_hidden_tui_subprocess_forwards_tui_startup_args(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(
        sys,
        "argv",
        ["chrys", "__tui_subprocess__", "-s", "session-1", "-a", "Code", "-C", "/repo"],
    )

    assert cli_app.main() == 0
    assert calls == [["chrys", "-s", "session-1", "-a", "Code", "-C", "/repo"]]


def test_chrys_session_arg_dispatches_to_tui(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "--session", "session-1"])

    assert cli_app.main() == 0
    assert calls == [["chrys", "--session", "session-1"]]


def test_chrys_without_run_routes_args_to_tui(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "status"])

    assert cli_app.main() == 0
    assert calls == [["chrys", "status"]]


def test_chrys_without_args_dispatches_to_tui(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(sys, "argv", ["chrys"])

    assert cli_app.main() == 0
    assert calls == [["chrys"]]


def test_chrys_help_shows_top_level_modes(monkeypatch, capsys) -> None:
    monkeypatch.setattr(sys, "argv", ["chrys", "--help"])

    assert cli_app.main() == 0
    out = capsys.readouterr()
    assert f"usage: {APP_COMMAND} " in out.out
    assert "Show this help message and exit" in out.out
    assert "show this help message and exit" not in out.out
    assert "--version" in out.out
    assert "--profile PROFILE" not in out.out
    assert "-s SESSION" in out.out
    assert "--session SESSION" in out.out
    assert "-a AGENT" in out.out
    assert "--agent AGENT" in out.out
    assert "agent profile id, name," in out.out
    assert "or display name" in out.out
    assert "-m MODEL" in out.out
    assert "--model MODEL" in out.out
    assert "active model profile id" in out.out
    assert "-C DIR" in out.out
    assert "--workdir DIR" in out.out
    assert "install" in out.out
    assert "  agent       List available agent profiles" in out.out
    assert "  model       List available model profiles" in out.out
    assert "  approval    List, revoke or clear remembered approvals" in out.out
    assert "  hook        List hooks and check hook configuration files" in out.out
    assert "  plugin      Validate, inspect, install, and manage plugins/bundles" in out.out
    assert "  workflow    List, validate and run workflows headlessly" in out.out
    assert "  rsi         Experimental RSI eval and profile optimize" in out.out
    assert "  workspace   List, create, edit or delete workspaces" in out.out
    assert (
        "agent, model, approval, hook, plugin, workflow, workspace and trajectory also work in the plural;" in out.out
    )
    assert "agent, model, approval, hook, plugin, workflow and workspace list when given no subcommand." in out.out
    assert "acp" in out.out
    assert "serve" in out.out
    assert f"Host the {APP_DISPLAY_NAME} TUI in a browser" in out.out
    assert "Run an Agent Client Protocol stdio server" in out.out
    assert "Run an agent headlessly until the final response" in out.out
    assert "Start the HTTP server" not in out.out
    assert f"{APP_COMMAND} <command> --help" in out.out


def test_chrys_short_help_shows_top_level_modes(monkeypatch, capsys) -> None:
    monkeypatch.setattr(sys, "argv", ["chrys", "-h"])

    assert cli_app.main() == 0
    out = capsys.readouterr()
    assert f"usage: {APP_COMMAND} " in out.out
    assert "Show this help message and exit" in out.out
    assert "show this help message and exit" not in out.out
    assert "--version" in out.out
    assert "run" in out.out
    assert "install" in out.out
    assert "  agent       " in out.out
    assert "  model       " in out.out
    assert "acp" in out.out
    assert "serve" in out.out
    assert "Run an Agent Client Protocol stdio server" in out.out
    assert "Start the HTTP server" not in out.out


@pytest.mark.parametrize("flag", ["-v", "--version"])
def test_chrys_version_prints_package_version(monkeypatch, capsys, flag: str) -> None:
    monkeypatch.setattr(sys, "argv", ["chrys", flag])

    assert cli_app.main() == 0
    out = capsys.readouterr()
    assert out.out == f"{__version__}\n"
    assert out.err == ""


def test_chrys_non_run_args_route_to_tui_unchanged(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_tui_main() -> None:
        calls.append(sys.argv[:])

    import chrys.app.tui.app as tui_app

    monkeypatch.setattr(tui_app, "main", fake_tui_main)
    monkeypatch.setattr(sys, "argv", ["chrys", "tui"])

    assert cli_app.main() == 0
    assert calls == [["chrys", "tui"]]


def test_chrys_install_dispatches_to_installer(monkeypatch) -> None:
    calls: list[bool] = []

    def fake_install_to_path() -> None:
        calls.append(True)

    monkeypatch.setattr("chrys.app.installer.install_to_path", fake_install_to_path)
    monkeypatch.setattr(sys, "argv", ["chrys", "install"])

    assert cli_app.main() == 0
    assert calls == [True]


def test_cancelled_install_leaves_legacy_settings_in_place(monkeypatch) -> None:
    config = get_platform().config_dir
    settings = config / "settings.yaml"
    legacy = "project.hooks_enabled: true\n"
    atomic_write_owner_only_text(settings, legacy)
    monkeypatch.setattr("chrys.app.installer.install_to_path", lambda: None)
    monkeypatch.setattr(sys, "argv", ["icode", "install"])

    assert cli_app.main() == 0
    assert settings.read_text(encoding="utf-8") == legacy
    assert not (config / "backups").exists()


def test_chrys_install_help_uses_capitalized_help_text(monkeypatch, capsys) -> None:
    monkeypatch.setattr(sys, "argv", ["chrys", "install", "--help"])

    with pytest.raises(SystemExit) as exc_info:
        cli_app.main()

    out = capsys.readouterr()
    assert exc_info.value.code == 0
    assert f"usage: {APP_COMMAND} install" in out.out
    assert "Show this help message and exit" in out.out
    assert "show this help message and exit" not in out.out


def test_chrys_install_rejects_additional_args(monkeypatch, capsys) -> None:
    monkeypatch.setattr(sys, "argv", ["chrys", "install", "extra"])

    with pytest.raises(SystemExit) as exc_info:
        cli_app.main()

    out = capsys.readouterr()
    assert exc_info.value.code == 2
    assert "install does not accept arguments" in out.err


@pytest.mark.parametrize(
    ("args", "expected"),
    [
        ([], {"purge": False, "assume_yes": False}),
        (["--purge"], {"purge": True, "assume_yes": False}),
        (["--purge", "-y"], {"purge": True, "assume_yes": True}),
        (["--yes"], {"purge": False, "assume_yes": True}),
    ],
)
def test_icode_uninstall_dispatches_its_flags(monkeypatch, args: list[str], expected: dict[str, bool]) -> None:
    calls: list[dict[str, bool]] = []

    def fake_uninstall(*, purge: bool, assume_yes: bool) -> int:
        calls.append({"purge": purge, "assume_yes": assume_yes})
        return 3

    monkeypatch.setattr("chrys.app.uninstaller.uninstall", fake_uninstall)
    monkeypatch.setattr(sys, "argv", ["icode", "uninstall", *args])

    assert cli_app.main() == 3
    assert calls == [expected]


def test_icode_uninstall_rejects_unknown_args_and_lists_itself(monkeypatch, capsys) -> None:
    monkeypatch.setattr(sys, "argv", ["icode", "uninstall", "--force"])

    with pytest.raises(SystemExit) as exc_info:
        cli_app.main()

    assert exc_info.value.code == 2
    assert "unrecognized arguments: --force" in capsys.readouterr().err

    monkeypatch.setattr(sys, "argv", ["icode", "--help"])
    assert cli_app.main() == 0
    assert "uninstall   Remove" in capsys.readouterr().out


def test_pyapp_build_scripts_use_cli_dispatcher() -> None:
    root = REPO_ROOT

    assert "PYAPP_EXEC_SPEC=chrys.app.cli.app:pyapp_main" in (root / "scripts" / "build.sh").read_text(encoding="utf-8")
    assert '$env:PYAPP_EXEC_SPEC = "chrys.app.cli.app:pyapp_main"' in (root / "scripts" / "build.ps1").read_text(
        encoding="utf-8"
    )
    assert 'PYAPP_EXEC_SPEC: "chrys.app.cli.app:pyapp_main"' in (root / ".github" / "workflows" / "cd.yml").read_text(
        encoding="utf-8"
    )


def test_pyapp_builds_hide_the_self_commands() -> None:
    """``icode uninstall`` replaces PyApp's ``self`` commands, which stay unreachable."""
    root = REPO_ROOT
    build_sh = (root / "scripts" / "build.sh").read_text(encoding="utf-8")
    build_ps1 = (root / "scripts" / "build.ps1").read_text(encoding="utf-8")
    cd_workflow = (root / ".github" / "workflows" / "cd.yml").read_text(encoding="utf-8")

    assert "export PYAPP_SELF_COMMAND=none\n" in build_sh
    assert '$env:PYAPP_SELF_COMMAND = "none"\n' in build_ps1
    assert 'PYAPP_SELF_COMMAND: "none"\n' in cd_workflow
    for text in (build_sh, build_ps1, cd_workflow):
        assert text.count("PYAPP_SELF_COMMAND") == 1


def test_pyapp_builds_share_the_runtime_patch() -> None:
    root = REPO_ROOT
    build_sh = (root / "scripts" / "build.sh").read_text(encoding="utf-8")
    build_ps1 = (root / "scripts" / "build.ps1").read_text(encoding="utf-8")
    cd_workflow = (root / ".github" / "workflows" / "cd.yml").read_text(encoding="utf-8")

    assert 'WHEEL_SOURCE="dist/icode_tui-${VERSION}-py3-none-any.whl"' in build_sh
    assert 'WHEEL="$(basename "$WHEEL_SOURCE")"' in build_sh
    assert 'PYAPP_DISTRIBUTION_PYTHON_PATH="python/python.exe"' in build_sh
    assert '$WheelSource = Join-Path "dist" "icode_tui-$Version-py3-none-any.whl"' in build_ps1
    assert "$Wheel = $WheelFile.Name" in build_ps1
    for build in (build_sh, build_ps1.replace("\\", "/"), cd_workflow):
        patch = build.index("pyapp/patch.py")
        assert build.index("PYAPP_SKIP_INSTALL") < patch < build.index("cargo build --release")
    assert 'uv run --offline --no-project python repo/scripts/pyapp/check_runtime.py "$binary"' in cd_workflow


@pytest.mark.parametrize(
    ("interpreter", "library", "stdlib"),
    [
        ("python.exe", "python314.dll", "Lib"),
        ("bin/python3.14", "lib/libpython3.14.dylib", "lib/python3.14"),
        ("bin/python3.14", "lib/libpython3.14.so.1.0", "lib/python3.14"),
    ],
)
def test_offline_launcher_checks_the_bundled_runtime(monkeypatch, tmp_path, interpreter, library, stdlib) -> None:
    from scripts.pyapp.patch import critical_files

    archive = tmp_path / "offline.tar.gz"
    monkeypatch.setenv("PYAPP_SKIP_INSTALL", "true")
    monkeypatch.setenv("PYAPP_PYTHON_VERSION", "3.14")
    monkeypatch.setenv("PYAPP_DISTRIBUTION_PATH", str(archive))
    monkeypatch.setenv("PYAPP_DISTRIBUTION_PYTHON_PATH", "python.exe" if stdlib == "Lib" else "bin/python3")
    required = [
        interpreter,
        library,
        f"{stdlib}/encodings/__init__.py",
        f"{stdlib}/site-packages/chrys/__init__.py",
        f"{stdlib}/site-packages/chrys/app/cli/app.py",
    ]
    if stdlib == "Lib":
        required.extend(["python3.dll", "vcruntime140.dll", "vcruntime140_1.dll"])

    def pack(names: list[str]) -> None:
        with tarfile.open(archive, "w:gz") as bundle:
            for name in [*names, "share/man/man1/python3.14.1", "bin/dotenv", "regenerated.pyc"]:
                entry = tarfile.TarInfo(f"python/{name}")
                entry.size = len(name)
                bundle.addfile(entry, io.BytesIO(name.encode()))

    pack(required)
    expected = {f"python/{name}": len(name) for name in required}
    assert critical_files() == expected
    monkeypatch.setenv("PYAPP_SKIP_INSTALL", "1")
    assert critical_files() == expected
    pack([name for name in required if name != library])
    with pytest.raises(ValueError, match="Missing or empty offline runtime file"):
        critical_files()

    monkeypatch.delenv("PYAPP_SKIP_INSTALL")
    monkeypatch.delenv("PYAPP_DISTRIBUTION_PATH")
    assert critical_files() == {}


def test_icode_is_the_only_command() -> None:
    """Every install, the dev environment included, starts iCode as ``icode`` alone."""
    pyproject = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    assert pyproject["project"]["scripts"] == {APP_COMMAND: "chrys.app.cli.app:main"}


def test_every_install_carries_the_whole_runtime() -> None:
    """PyPI, PyApp and offline installs all get the TUI, document and telemetry stacks, with no extras to pick."""
    root = REPO_ROOT
    pyproject = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    project = pyproject["project"]

    def names(requirements: list[str]) -> set[str]:
        return {
            re.sub(r"[-_.]+", "-", re.match(r"[A-Za-z0-9][A-Za-z0-9._-]*", item)[0]).lower() for item in requirements
        }

    assert project["name"] == "iCode-TUI"
    assert "optional-dependencies" not in project
    runtime = names(project["dependencies"])
    assert {
        "setproctitle",
        "textual",
        "textual-serve",
        "psutil",
        "watchdog",
        "pywinpty",
        "pypdf",
        "python-docx",
        "python-pptx",
        "openpyxl",
        "xlrd",
        "opentelemetry-sdk",
        "opentelemetry-exporter-otlp-proto-grpc",
        "opentelemetry-instrumentation-logging",
        # The vendored sandbox server imports these; they are not pulled in by the rest of the set.
        "fastapi",
        "uvicorn",
    } <= runtime
    # Test and lint tools stay in the dev group, which never reaches the published metadata.
    dev = names([item for item in pyproject["dependency-groups"]["dev"] if isinstance(item, str)])
    assert {"pytest", "ruff", "ty", "babel"} <= dev
    assert not dev & runtime

    for relative in (
        ".github/workflows/ci.yml",
        ".github/workflows/cd.yml",
        "scripts/build.sh",
        "scripts/build.ps1",
        "scripts/build_offline_dist.sh",
        "scripts/build_offline_dist.ps1",
    ):
        text = (root / relative).read_text(encoding="utf-8")
        assert "PYAPP_PROJECT_FEATURES" not in text, relative
        assert "--extra" not in text, relative
        assert "Extras" not in text, relative


def test_offline_wheel_overrides_match_the_lock() -> None:
    # build_offline_dist.sh refuses an override whose version differs from
    # uv.lock, but only once a Linux offline distribution is built; a pin bump
    # that forgets the rebuilt wheel should fail here instead.
    lock = tomllib.loads((REPO_ROOT / "uv.lock").read_text(encoding="utf-8"))
    locked: dict[str, set[str]] = {}
    for package in lock["package"]:
        locked.setdefault(package["name"], set()).add(package["version"])
    # The offline binaries ship the CPython version .python-version pins.
    python_version = re.fullmatch(r"3\.(\d+)\.\d+", (REPO_ROOT / ".python-version").read_text(encoding="utf-8").strip())
    assert python_version is not None
    abi = f"cp3{python_version.group(1)}"
    manifest = (REPO_ROOT / "scripts" / "offline_wheel_overrides.txt").read_text(encoding="utf-8")

    machines: dict[str, set[str]] = {}
    for raw in manifest.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        project, version, machine, sha256, url = line.split()
        assert locked.get(project) == {version}, line
        assert re.fullmatch(r"[0-9a-f]{64}", sha256), line
        # The main repository's CD downloads these, so each wheel must be
        # published there, not on a fork, in a release tagged for its version.
        assert url.startswith(f"https://github.com/openJiuwen-ai/iCode/releases/download/{project}-{version}-"), line
        filename = url.rsplit("/", 1)[1]
        assert filename.startswith(f"{project}-{version}-{abi}-{abi}-"), line
        assert filename.endswith(f"_{machine}.whl"), line
        machines.setdefault(project, set()).add(machine)

    # PyPI has no glibc 2.17 Pillow wheel for either machine CD builds the
    # Linux offline binaries on.
    assert machines.get("pillow") == {"x86_64", "aarch64"}


def test_offline_source_builds_use_the_build_requirements_pinned_by_hash() -> None:
    """Both offline scripts build sdists with the build requirements offline_build_constraints.txt pins."""
    scripts = REPO_ROOT / "scripts"
    pins: dict[str, str] = {}
    for raw in (scripts / "offline_build_constraints.txt").read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        # uv verifies a build requirement's hash only when it is listed with one.
        match = re.fullmatch(r"([A-Za-z0-9._-]+)==(\S+) --hash=sha256:[0-9a-f]{64}", line)
        assert match is not None, line
        pins[match.group(1)] = match.group(2)
    # Keep the Windows on Arm build on the existing MSVC spawn() path.
    assert int(pins["setuptools"].split(".")[0]) < 84
    # grpcio 1.86.1 leaves the generator version open within Cython~=3.2.
    assert "cython" in pins
    for script in ("build_offline_dist.sh", "build_offline_dist.ps1"):
        text = (scripts / script).read_text(encoding="utf-8")
        assert "--build-constraints" in text and "offline_build_constraints.txt" in text, script


def test_released_wheels_are_installed_and_run_as_pypi_users_get_them() -> None:
    """CD's release wheel and CI's identical build pass scripts/check_wheel.py, CI's on Linux, macOS and Windows."""
    workflows = REPO_ROOT / ".github" / "workflows"
    ci = yaml.safe_load((workflows / "ci.yml").read_text(encoding="utf-8"))
    ci_jobs = ci["jobs"]
    cd_jobs = yaml.safe_load((workflows / "cd.yml").read_text(encoding="utf-8"))["jobs"]

    def commands(job: dict) -> list[str]:
        return [step["run"] for step in job["steps"] if "run" in step]

    check_all = "python scripts/check_wheel.py --all-ripgrep dist/icode_tui-*.whl"
    assert re.fullmatch(r"3\.15\.\d+", ci["env"]["WHEEL_COMPAT_PYTHON"])
    compat = 'python scripts/check_wheel.py --python "$WHEEL_COMPAT_PYTHON"'
    # CD calls CI for arbitrary release refs, including ones without --python.
    compat_all = f"{compat} --all-ripgrep dist/icode_tui-*.whl"
    [compat_build] = [step for step in ci_jobs["build"]["steps"] if step.get("run") == compat_all]
    assert compat_build["if"] == "${{ github.event_name == 'pull_request' }}"
    assert not compat_build.get("continue-on-error", False)
    assert not any(command.startswith(compat) for command in commands(cd_jobs["build-wheel"]))
    for job in (ci_jobs["build"], cd_jobs["build-wheel"]):
        steps = commands(job)
        assert all("if" not in step for step in job["steps"] if step.get("run") == check_all)
        build = next(i for i, command in enumerate(steps) if command.startswith("uv build"))
        # Every platform's ripgrep goes into the wheel before it is built, and the check follows the build.
        assert steps.index("./scripts/fetch_rg.sh --all") < build < steps.index(check_all)

    for platform in ("macos", "windows"):
        core = ci_jobs[f"test_{platform}_core"]
        assert core["runs-on"] == f"{platform}-latest"
        assert core["needs"] == "build"
        [row] = core["strategy"]["matrix"]["include"]
        assert row["label"] == f"{platform}/core"
        download = next(step for step in core["steps"] if step.get("id") == "wheel")
        assert download["uses"].startswith("actions/download-artifact@")
        assert download["with"] == {"name": "dist", "path": "dist"}
        assert f"matrix.label == '{platform}/core'" in download["if"]
        install = next(step for step in core["steps"] if "check_wheel.py" in step.get("run", ""))
        assert core["steps"].index(download) < core["steps"].index(install)
        assert install["if"] == "${{ !cancelled() && steps.wheel.outcome == 'success' }}"
        assert install["run"] == "python scripts/check_wheel.py dist/icode_tui-*.whl"
        compat_install = next(step for step in core["steps"] if step.get("run") == f"{compat} dist/icode_tui-*.whl")
        assert core["steps"].index(download) < core["steps"].index(compat_install)
        assert compat_install["if"] == (
            "${{ github.event_name == 'pull_request' && !cancelled() && steps.wheel.outcome == 'success' }}"
        )
        assert not compat_install.get("continue-on-error", False)


def test_releases_upload_the_checked_wheel_to_pypi_without_a_stored_secret() -> None:
    """Only the main repository's release-tag runs upload, by Trusted Publishing, the wheel whose version the tag names."""
    workflows = REPO_ROOT / ".github" / "workflows"
    cd = yaml.safe_load((workflows / "cd.yml").read_text(encoding="utf-8"))
    # Only dispatched (PyYAML reads the `on` key as YAML 1.1's true): the mirror's later push of each
    # release tag must not rebuild the release.
    assert list(cd[True]) == ["workflow_dispatch"]
    cd_jobs = cd["jobs"]
    release_runs = cd_jobs["release"]["if"]

    build = cd_jobs["build-wheel"]["steps"]
    names = [step.get("name") or step.get("run") or step["uses"] for step in build]
    check = names.index("Check the release tag names the wheel's version")
    # The tag is checked on every run that releases, after the build and before the wheel is handed on.
    assert build[check]["if"] == release_runs
    # A run on a tag builds that very tag: the environment admits the run's ref, not the `ref` input.
    assert '"$TAG" != "$GITHUB_REF_NAME"' in build[check]["run"]
    handed_on = next(i for i, name in enumerate(names) if "upload-artifact" in name)
    assert names.index("uv build --wheel") < check < handed_on

    publish = cd_jobs["publish-pypi"]
    # A release run on a tag, never one dispatched from a branch: the run's ref is what the environment admits.
    assert publish["if"] == "github.repository == 'openJiuwen-ai/iCode' && startsWith(github.ref, 'refs/tags/v')"
    assert publish["needs"] == "build-wheel"
    # The publisher registered on PyPI names this environment; its OIDC token is the only credential.
    assert publish["environment"]["name"] == "pypi"
    assert publish["permissions"] == {"id-token": "write"}
    download, upload = publish["steps"]
    assert download["uses"].startswith("actions/download-artifact@")
    assert download["with"] == {"name": "wheel", "path": "dist"}
    assert upload["uses"].startswith("pypa/gh-action-pypi-publish@")
    # No password, no other index and no skip-existing: a version PyPI already has fails the upload.
    assert "with" not in upload

    # tag-release dispatches the release run on the tag it pushed, building that same tag.
    tag_release = yaml.safe_load((workflows / "tag-release.yml").read_text(encoding="utf-8"))
    trigger = next(step for step in tag_release["jobs"]["tag"]["steps"] if step.get("name") == "Trigger CD pipeline")
    tag = '"v${{ steps.version.outputs.current }}"'
    assert trigger["run"] == f"gh workflow run cd.yml --ref {tag} -f ref={tag}"


@pytest.mark.parametrize("selector", ["--workspace", "--workspace="])
def test_guard_reads_the_selected_workspace_policy_before_startup(tmp_path, monkeypatch, selector):
    from chrys.foundation import guard
    from chrys.service.workspaces.registry import WorkspaceRegistry
    from tests.support.secure_files import plant_owner_only_bytes

    selected = tmp_path / "selected"
    (selected / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(selected / ".chrys" / "settings.yaml", b"sandbox.files.enabled: true\n")
    config = get_platform().config_dir
    config.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(config / "settings.yaml", b"workdir.config_enabled: true\n")
    WorkspaceRegistry().create(name="Selected", primary=str(selected))
    monkeypatch.setattr(guard, "_current", guard._NoGuard())

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_process_guard", missing)
    args = [selector, "Selected"] if selector == "--workspace" else [selector + "Selected"]
    rest = cli_app._enable_sandbox(["run", *args, "hello"])
    assert rest == ["run", *args, "hello"]
    assert guard.current().status().requested is True
    assert guard.current().status().state == "inactive"


@pytest.mark.parametrize("option", ["--w", "--wo", "--wor", "--work", "--workdir"])
def test_guard_workdir_alias_reads_the_same_policy_as_the_command(tmp_path, monkeypatch, option):
    from chrys.foundation import guard
    from tests.support.secure_files import plant_owner_only_bytes

    selected = tmp_path / "selected"
    (selected / ".chrys").mkdir(parents=True)
    plant_owner_only_bytes(selected / ".chrys" / "settings.yaml", b"sandbox.files.enabled: true\n")
    get_platform().config_dir.mkdir(parents=True, exist_ok=True)
    plant_owner_only_bytes(get_platform().config_dir / "settings.yaml", b"workdir.config_enabled: true\n")
    monkeypatch.setattr(guard, "_current", guard._NoGuard())

    def missing():
        raise LookupError("test guard unavailable")

    monkeypatch.setattr(guard, "_load_process_guard", missing)
    cli_app._enable_sandbox(["run", option, str(selected), "hello"])
    assert guard.current().status().requested is True


def test_remote_preserves_host_paths_and_command_arguments(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.app.tui.remote import RemoteApp
    from chrys.foundation.patches import textual_extended_keys, textual_kitty_keyboard

    patches = []
    monkeypatch.setattr(textual_kitty_keyboard, "apply_runtime_patch", lambda: patches.append("kitty"))
    monkeypatch.setattr(textual_extended_keys, "apply_runtime_patch", lambda: patches.append("extended"))
    command = ["ssh", "-T", "dev", "icode", "acp", "--sandbox", "-C", "/different"]
    cwd = "/only on the remote host/repo"
    session = "f" * 32
    monkeypatch.setattr(sys, "argv", [APP_COMMAND, "remote", "-C", cwd, "-s", session, "--", *command])

    def capture(app: RemoteApp) -> int:
        assert patches == ["kitty", "extended"]
        assert app.remote.cwd == cwd
        assert app.remote.session_id == session
        assert app.command == command
        return 0

    monkeypatch.setattr(RemoteApp, "run", capture)
    assert cli_app.main() == 0


def test_remote_resume_selects_on_the_host(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.app.tui.remote import RemoteApp

    def capture(app: RemoteApp) -> int:
        assert app.remote.resume and not app.remote.session_id
        assert app.remote.cwd == "/remote"
        return 0

    monkeypatch.setattr(RemoteApp, "run", capture)
    monkeypatch.setattr(sys, "argv", [APP_COMMAND, "remote", "--resume", "-C", "/remote", "--", "icode", "acp"])
    assert cli_app.main() == 0


@pytest.mark.parametrize(
    "args",
    [
        [],
        ["--"],
        ["-s", "a" * 12, "--", "icode", "acp"],
        ["--sandbox", "--", "icode", "acp"],
        ["--resume", "-s", "a" * 32, "--", "icode", "acp"],
    ],
)
def test_remote_requires_command_and_unambiguous_session(monkeypatch: pytest.MonkeyPatch, args: list[str]) -> None:
    monkeypatch.setattr(sys, "argv", [APP_COMMAND, "remote", "-C", "/srv", *args])
    with pytest.raises(SystemExit) as error:
        cli_app.main()
    assert error.value.code == 2
