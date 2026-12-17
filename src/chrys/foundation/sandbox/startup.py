# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolve sandbox settings and startup flags without loading a runtime."""

from __future__ import annotations

import os
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.sandbox.selection import (
    BACKEND_CHOICES,
    SandboxBackend,
    SandboxSelection,
    sandbox_paths,
    select_backend,
)

ENV_ENABLED = "CHRYS_FILE_SANDBOX"
ENV_ON_UNAVAILABLE = "CHRYS_FILE_SANDBOX_ON_UNAVAILABLE"
FORK_FILE_OVERRIDE = "--__sandbox-file-override"


@dataclass
class Decision:
    """Whether a guard was asked for, and what to do when it can't be had."""

    enabled: bool = False
    backend: str = "process"
    selected_enabled: bool = False
    """Common selection; ``enabled`` above refers only to the process guard."""
    source: str = "default"  # default | settings | workdir | env | cli
    file_flag: bool | None = None
    """Explicit legacy CLI switch, retained for the settings loader's CLI layer."""
    on_unavailable: str = "refuse"  # refuse | warn
    workdir_off_ignored: bool = False
    """The working directory's settings asked to turn it off, which they cannot."""
    launch_roots: tuple[str, ...] | None = None
    """Startup directories resolved by the frontend; None uses the basic cwd parser."""
    configuration_warnings: list[str] = field(default_factory=list)
    """Safe diagnostics for invalid trusted values; never include their raw contents."""
    settings_problem: str = ""
    """Why the user's settings file could not be read; its sandbox settings were not used."""
    json_stderr: bool = False
    """Whether startup diagnostics should be emitted as JSON lines on stderr (``run --json``)."""


def as_bool(value: Any) -> bool | None:
    from chrys.foundation.config.coercion import bool_coercer

    coerced = bool_coercer()(value)
    return coerced.value if isinstance(coerced.value, bool) else None


def settings_doc(path: Path, *, owned: bool = False, problems: list[str] | None = None) -> dict[str, Any]:
    """``sandbox.*`` and ``workdir.config_enabled`` from a settings document (nested or dotted keys).

    *owned* is the user's own document: read by its real path, so a config
    folder or settings file kept elsewhere through a link (dotfiles) still counts.
    A working directory's document is read as untrusted: never through a link.
    Trust keys saved under their previous names count as the loader reads them.

    A missing document is empty. One that exists but can't be read or parsed is
    empty too, and for the user's own document the reason goes to *problems*:
    a broken file must not turn the sandbox off without a word.
    """
    try:
        from chrys.foundation.config.user_settings import settings_edit
        from chrys.foundation.config.yaml_store import read_yaml_doc_readonly

        document = path
        if owned:
            # An absent preference file is normal, a broken link is not.
            document = path.resolve(strict=path.is_symlink())
        doc = read_yaml_doc_readonly(document, strict=owned) or {}
        settings_edit(doc)
    except Exception as exc:
        if owned and problems is not None:
            problems.append(str(exc) or type(exc).__name__)
        return {}
    from chrys.foundation.config.settings import Settings
    from chrys.foundation.config.spec import specs_by_field
    from chrys.foundation.config.user_settings import flatten_user_doc

    known = frozenset(entry.key for entry in specs_by_field(Settings).values())
    flat, _unknown = flatten_user_doc(doc, known)
    return {k: v for k, v in flat.items() if k.startswith("sandbox.") or k == "workdir.config_enabled"}


def launch_dirs(argv: list[str]) -> list[str]:
    """The working directory a command starts in (``-C``/``--workdir`` or cwd); none if cwd is gone.

    A deleted current directory is the command's to report, as it does
    without a guard: nothing here may fail first.
    """
    try:
        for index, arg in enumerate(argv):
            if arg in ("-C", "--workdir") and index + 1 < len(argv):
                return [os.path.abspath(os.path.expanduser(argv[index + 1]))]
            if arg.startswith("--workdir="):
                return [os.path.abspath(os.path.expanduser(arg.split("=", 1)[1]))]
        return [os.getcwd()]
    except OSError:
        return []


def parse_flags(argv: list[str]) -> tuple[list[str], bool | None, str | None]:
    """Take startup sandbox options, leaving literal arguments after ``--`` alone."""
    rest: list[str] = []
    wanted: bool | None = None
    policy: str | None = None
    args = iter(argv)
    for arg in args:
        if arg == "--":
            rest.extend([arg, *args])
            break
        if arg in ("--sandbox", "--no-sandbox"):
            wanted = arg == "--sandbox"
        elif arg == "--sandbox-on-unavailable" or arg.startswith("--sandbox-on-unavailable="):
            value = next(args, "") if arg == "--sandbox-on-unavailable" else arg.split("=", 1)[1]
            if value not in {"refuse", "warn"}:
                emit_startup_error(
                    f"{APP_DISPLAY_NAME}: --sandbox-on-unavailable must be refuse or warn\n",
                    as_json=wants_json_stderr(argv),
                    code="sandbox_config_error",
                    message="--sandbox-on-unavailable must be refuse or warn",
                )
                raise SystemExit(2)
            policy = value
        else:
            rest.append(arg)
    return rest, wanted, policy


def strip_flags(argv: list[str]) -> tuple[list[str], bool | None]:
    """The command arguments and the last sandbox switch, ignoring literal arguments after ``--``."""
    rest, wanted, _policy = parse_flags(argv)
    return rest, wanted


def startup_flags(enabled: bool | None, on_unavailable: str | None = None) -> list[str]:
    """Explicit startup choices for a newly launched iCode process."""
    flags = [] if enabled is None else ["--sandbox" if enabled else "--no-sandbox"]
    if on_unavailable is not None:
        flags.append(f"--sandbox-on-unavailable={on_unavailable}")
    return flags


def decide(
    argv: list[str],
    config_dir: Path,
    env: Mapping[str, str] | None = None,
    *,
    fork_selection: SandboxSelection | None = None,
    resolve_launch_roots: Callable[[list[str]], list[str]] | None = None,
) -> tuple[list[str], Decision]:
    """Strip ``--sandbox``/``--no-sandbox`` from *argv* and decide whether a guard is asked for."""
    from chrys.foundation.config.coercion import CoerceStatus, bool_coercer, choice_coercer

    environ: Mapping[str, str] = os.environ if env is None else env
    problems: list[str] = []
    doc = settings_doc(config_dir / "settings.yaml", owned=True, problems=problems)
    decision = Decision(settings_problem="; ".join(problems), json_stderr=wants_json_stderr(argv))
    for suffix in ("main.allow_paths", "commands.allow_paths", "commands.write_paths", "floor.extra"):
        key = f"sandbox.files.{suffix}"
        if (raw := doc.get(key)) is not None:
            discarded: list[object] = []
            sandbox_paths(raw, discarded=discarded)
            if discarded:
                decision.configuration_warnings.append(f"invalid entries in {key}; expected text paths")
    user_enabled = bool_coercer()(doc.get("sandbox.files.enabled"))
    if user_enabled.usable:
        decision.enabled, decision.source = user_enabled.value, "settings"
    elif user_enabled.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append("invalid sandbox.files.enabled; expected a boolean")

    def roots() -> tuple[str, ...]:
        if decision.launch_roots is None:
            decision.launch_roots = tuple((resolve_launch_roots or launch_dirs)(argv))
        return decision.launch_roots

    workdir_dirs = roots() if as_bool(doc.get("workdir.config_enabled")) is True else ()
    workdir_enabled = None
    if workdir_dirs:
        from chrys.foundation.platform.runtime_paths import is_same_entry

        candidate = Path(workdir_dirs[0]) / ".chrys" / "settings.yaml"
        if not is_same_entry(candidate, config_dir / "settings.yaml"):
            workdir_enabled = as_bool(settings_doc(candidate).get("sandbox.files.enabled"))
        if workdir_enabled is False:
            decision.workdir_off_ignored = True
    policy_coercer = choice_coercer(choices=("refuse", "warn"))
    on_unavailable = policy_coercer(doc.get("sandbox.files.on_unavailable"))
    if on_unavailable.usable:
        decision.on_unavailable = on_unavailable.value
    elif on_unavailable.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append("invalid sandbox.files.on_unavailable; expected refuse or warn")
    env_value = bool_coercer()(environ.get(ENV_ENABLED))
    if env_value.usable:
        decision.enabled, decision.source = env_value.value, "env"
    elif env_value.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append(
            f"invalid {ENV_ENABLED}; expected a boolean; keeping lower-priority policy"
        )
    env_unavailable = policy_coercer(environ.get(ENV_ON_UNAVAILABLE))
    if env_unavailable.usable:
        decision.on_unavailable = env_unavailable.value
    elif env_unavailable.status is CoerceStatus.INVALID:
        decision.configuration_warnings.append(
            f"invalid {ENV_ON_UNAVAILABLE}; expected refuse or warn; keeping lower-priority policy"
        )
    rest, flag, policy = parse_flags(argv)
    if policy is not None:
        decision.on_unavailable = policy
    if flag is not None:
        decision.enabled, decision.source = flag, "cli"
    if fork_selection is not None:
        # A forked window's explicit startup snapshot takes precedence over
        # on-disk settings (which may hold a pending switch or invalid edit)
        # without writing CHRYS_SANDBOX_* into os.environ.
        options = rest[: rest.index("--")] if "--" in rest else rest
        if FORK_FILE_OVERRIDE in options:
            rest.remove(FORK_FILE_OVERRIDE)
            decision.file_flag = flag
        decision.backend = fork_selection.backend
        decision.selected_enabled = fork_selection.enabled
        decision.enabled = fork_selection.enabled and fork_selection.backend == SandboxBackend.PROCESS
        if decision.source not in {"env", "cli"}:
            decision.source = "cli"
        if decision.enabled:
            roots()
        return rest, decision
    decision.file_flag = flag
    backend_coercer = choice_coercer(choices=BACKEND_CHOICES)
    backend_env = backend_coercer(environ.get("CHRYS_SANDBOX_BACKEND"))
    backend_value = backend_env
    if backend_value.status is CoerceStatus.MISSING:
        backend_value = backend_coercer(doc.get("sandbox.backend"))
    if backend_value.status is CoerceStatus.INVALID:
        raise ValueError("sandbox.backend must select a supported backend.")
    backend = backend_value.value if backend_value.usable else ""
    common_env = bool_coercer()(environ.get("CHRYS_SANDBOX_ENABLED"))
    enabled_value = common_env
    if enabled_value.status is CoerceStatus.MISSING:
        enabled_value = bool_coercer()(doc.get("sandbox.enabled"))
    if enabled_value.status is CoerceStatus.INVALID:
        raise ValueError("sandbox.enabled is invalid; no sandbox selection can be made.")
    enabled = enabled_value.value if enabled_value.usable else False
    if (
        workdir_enabled is True
        and not backend
        and not enabled_value.usable
        and not decision.enabled
        and decision.source not in {"env", "cli"}
    ):
        decision.enabled, decision.source = True, "workdir"
    selection = select_backend(
        backend=backend,
        enabled=enabled,
        files_enabled=decision.enabled,
        legacy_process_flag=decision.enabled if flag is not None or env_value.usable else None,
    )
    if selection.problem:
        if flag is True and enabled and backend != SandboxBackend.PROCESS:
            shell = SandboxBackend.JIUWENBOX.value
            raise ValueError(f"--sandbox conflicts with enabled {shell}. Omit --sandbox to use {shell}.")
        raise ValueError(selection.problem)
    decision.backend = selection.backend
    decision.selected_enabled = selection.enabled
    decision.enabled = selection.enabled and selection.backend == "process"
    if decision.source not in {"env", "cli"} and (backend or enabled_value.usable):
        decision.source = "env" if common_env.usable or backend_env.usable else "settings"
    if decision.enabled:
        roots()
    return rest, decision


def wants_json_stderr(argv: list[str]) -> bool:
    """Whether this headless command expects startup diagnostics as JSON lines."""
    before_sep = argv[: argv.index("--")] if "--" in argv else argv
    positionals: list[str] = []
    skip_next = False
    for arg in before_sep:
        if skip_next:
            skip_next = False
            continue
        if arg == "--sandbox-on-unavailable":
            skip_next = True
            continue
        if arg in {"--sandbox", "--no-sandbox"} or arg.startswith("--sandbox-on-unavailable="):
            continue
        if not arg.startswith("-"):
            positionals.append(arg)
            break
    return (
        bool(positionals)
        and positionals[0] in {"run", "workflow", "workflows", "plugin", "plugins"}
        and "--json" in before_sep
    )


def emit_startup_error(text: str, *, as_json: bool, code: str = "sandbox_unavailable", message: str = "") -> None:
    """Write a startup sandbox error to stderr as plain text or one JSON line."""
    if as_json:
        import json

        sys.stderr.write(json.dumps({"error": message or text.strip(), "code": code}, ensure_ascii=False) + "\n")
    else:
        sys.stderr.write(text)
    sys.stderr.flush()


def emit_startup_warning(text: str, *, as_json: bool, code: str = "sandbox_warning", message: str = "") -> None:
    """Write a startup sandbox warning to stderr as plain text or one JSON line."""
    if as_json:
        import json

        sys.stderr.write(json.dumps({"warning": message or text.strip(), "code": code}, ensure_ascii=False) + "\n")
    else:
        sys.stderr.write(text)
    sys.stderr.flush()
