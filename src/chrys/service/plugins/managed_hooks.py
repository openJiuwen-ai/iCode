# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Managed plugin hooks: compile a package hook entry to a credential-free node and run it under its grant.

A hook component points at a native hooks file (``hooks/format.yaml``) and selects one entry
(``entry``). The entry's script is fixed to a package-relative path, either written once in the
native ``run.path`` (relative to the hook file) or bound once through ``bindings`` ``run.path:
{ref: exec/<id>}``. Binding slots understood for a hook component:

* ``run.path`` — ``{ref: exec/<id>}``, a resource declared in ``resources``.
* ``interpreter`` — ``{input: <key>}`` for an ``interpreter`` input; its pin fixes path and digest.
* ``args`` — extra argv items: a literal string, ``{input: <path key>}`` or ``{setting: <key>}``.
* ``env`` — ``{NAME: literal | {input: <key>} | {setting: <key>}}``. A secret input stays an
  environment-variable reference in the compiled node and is read only when the hook starts.

``merge_managed_hooks`` combines the active subscriptions in scope order. Every managed run, queued or not, re-checks its grant, the script and interpreter digests and
the environment references right before the process starts.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import posixpath
import re
import sys
from collections.abc import Mapping
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from chrys.foundation import guard
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.script_commands import build_script_command
from chrys.service.hooks.events import GATED_EVENTS, HookEvent
from chrys.service.hooks.loader import (
    HOOKS_FILE_NAMES,
    HooksConfigError,
    parse_hooks_dict,
    parse_hooks_file,
    workdir_hooks_dir,
)
from chrys.service.hooks.manager import HookManager
from chrys.service.hooks.runner import HookResult
from chrys.service.hooks.schema import HookConfig, HookRun, HookSettings, MergedHooksFile
from chrys.service.plugins.errors import ManifestError, StateError, StoreCorruptionError
from chrys.service.plugins.manifest import ComponentSpec, PluginManifest, load_yaml_strict
from chrys.service.plugins.resolver import admission_is_current, resolve_scope_view
from chrys.service.plugins.state import PluginState, load_state

if TYPE_CHECKING:
    from chrys.service.mutations.restore_view import RollbackFiles

_SCHEMA = 1
_KNOWN_SUFFIXES = frozenset({".py", ".ps1", ".sh", ".bash", ".zsh", ".js", ".mjs", ".rb", ".pl"})
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_RESERVED_ENV = frozenset(
    {
        "PATH",
        "HOME",
        "USERPROFILE",
        "SYSTEMROOT",
        "WINDIR",
        "SHELL",
        "COMSPEC",
        "LD_PRELOAD",
        "DYLD_INSERT_LIBRARIES",
        "PYTHONPATH",
        "PYTHONHOME",
    }
)
_RESERVED_ENV_PREFIXES = ("CHRYS_", "ICODE_", "LD_", "DYLD_")
_SLOTS = frozenset({"run.path", "interpreter", "args", "env"})
_ROOT_KEYS = frozenset({"version", "hooks"})


def _fail(message: str, code: str = "invalid_hook") -> ManifestError:
    return ManifestError(message, code=code)


# ---------------------------------------------------------------------------
# compile
# ---------------------------------------------------------------------------


def _relative(base: str, rel: Any, label: str) -> str:
    """A package-relative POSIX path: no absolute, drive, backslash, empty or ``..`` parts."""
    if (
        not isinstance(rel, str)
        or not rel
        or "\\" in rel
        or "\x00" in rel
        or rel.startswith("/")
        or re.match(r"^[A-Za-z]:", rel)
    ):
        raise _fail(f"{label} must be a package-relative path with '/' separators.", "invalid_hook_path")
    parts = rel.split("/")
    if any(part in ("", "..") for part in parts):
        raise _fail(f"{label} must stay inside the package.", "invalid_hook_path")
    joined = posixpath.normpath(posixpath.join(base, rel))
    if joined in (".", "..") or joined.startswith(("../", "/")):
        raise _fail(f"{label} must stay inside the package.", "invalid_hook_path")
    return joined


def _bytes(files: Mapping[str, bytes], path: str, label: str) -> bytes:
    data = files.get(path)
    if not isinstance(data, bytes):
        raise _fail(f"Missing {label} {path!r} in the package.", "missing_hook_file")
    return data


def _entry(comp: ComponentSpec, files: Mapping[str, bytes]) -> dict[str, Any]:
    try:
        text = _bytes(files, comp.path, "hook file").decode("utf-8")
        raw = load_yaml_strict(text, source_label=comp.path)
    except UnicodeDecodeError, ValueError, RecursionError:
        raise _fail(f"Hook file {comp.path!r} is not valid UTF-8 YAML or JSON.", "invalid_hook_file") from None
    if not isinstance(raw, dict) or raw.get("version", 1) != 1 or set(raw) - _ROOT_KEYS:
        raise _fail(f"Hook file {comp.path!r} accepts only 'version' and 'hooks'.", "invalid_hook_file")
    hooks = raw.get("hooks")
    if not isinstance(hooks, list) or not all(isinstance(item, dict) for item in hooks):
        raise _fail(f"Hook file {comp.path!r} needs a 'hooks' list of mappings.", "invalid_hook_file")
    if len({h["id"] for h in hooks if isinstance(h.get("id"), str)}) != len(hooks):
        raise _fail("Every hook must have a unique id.")
    chosen = [item for item in hooks if comp.entry and item.get("id") == comp.entry]
    if not comp.entry and len(hooks) == 1:
        chosen = list(hooks)
    if len(chosen) != 1:
        raise _fail(
            f"Hook file {comp.path!r} must contain exactly one entry for {comp.component_id!r}.", "invalid_hook_entry"
        )
    return dict(chosen[0])


def _scalar(value: Any, label: str) -> str:
    if isinstance(value, str) or (
        isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    ):
        text = str(value)
        if "\x00" in text:
            raise _fail(f"{label} contains a NUL byte.", "invalid_hook_binding")
        return text
    raise _fail(f"{label} must be a string or number.", "invalid_hook_binding")


def _path_pin(value: Any, label: str) -> str:
    path = value.get("path") if isinstance(value, dict) else value
    if not isinstance(path, str) or not path or "\x00" in path:
        raise _fail(f"{label} requires a verified path.", "invalid_hook_binding")
    return path


def _expression(
    expr: Any,
    manifest: PluginManifest,
    settings: dict[str, Any],
    inputs: dict[str, Any],
    label: str,
    *,
    allow_secret: bool,
    strict: bool,
) -> dict[str, Any] | None:
    """One value: ``{"value": str}``, or for a secret ``{"env": NAME, "prefix": str}``; None when optional and unset."""
    if isinstance(expr, str):
        return {"value": expr}
    if not isinstance(expr, dict) or len(expr) not in (1, 2):
        raise _fail(f"{label} must be a string, an input binding or a setting binding.", "invalid_hook_binding")
    if set(expr) == {"setting"}:
        key = expr["setting"]
        if key not in settings:
            if strict or key not in manifest.settings:
                raise _fail(f"{label} refers to setting {key!r} without a value.", "invalid_hook_binding")
            return {"value": ""}
        return {"value": _scalar(settings[key], label)}
    if not set(expr) <= {"input", "prefix"} or "input" not in expr:
        raise _fail(f"{label} must be a string, an input binding or a setting binding.", "invalid_hook_binding")
    key = expr["input"]
    spec = manifest.inputs.get(key) if isinstance(key, str) else None
    if spec is None:
        raise _fail(f"{label} refers to undeclared input {key!r}.", "invalid_hook_binding")
    prefix = expr.get("prefix", "")
    if spec.input_type == "secret":
        if not allow_secret or not isinstance(prefix, str) or any(c in prefix for c in "\r\n\x00"):
            raise _fail(f"{label} cannot use secret input {key!r} here.", "invalid_hook_binding")
    elif "prefix" in expr or spec.input_type not in ("path", "interpreter"):
        raise _fail(f"{label} cannot use input {key!r} here.", "invalid_hook_binding")

    value = inputs.get(key)
    if value is None:
        if strict and not spec.optional:
            raise _fail(f"Bind required input {key!r} before enabling this hook.", "missing_input")
        return None if spec.optional else {"value": ""}
    if spec.input_type == "secret":
        env = value.get("env") if isinstance(value, dict) else None
        if not isinstance(env, str) or not _ENV_NAME.fullmatch(env):
            raise _fail(f"{label} cannot use secret input {key!r} here.", "invalid_hook_binding")
        return {"env": env, "prefix": prefix}
    return {"value": _path_pin(value, label)}


def _env_name(name: Any) -> str:
    if (
        not isinstance(name, str)
        or not _ENV_NAME.fullmatch(name)
        or name.upper() in _RESERVED_ENV
        or name.upper().startswith(_RESERVED_ENV_PREFIXES)
    ):
        raise _fail(f"Invalid or reserved environment name {name!r}.", "invalid_hook_binding")
    return name


def _interpreter(slot: Any, manifest: PluginManifest, inputs: dict[str, Any], *, strict: bool) -> dict[str, str] | None:
    if slot is None:
        return None
    key = slot.get("input") if isinstance(slot, dict) and set(slot) == {"input"} else None
    spec = manifest.inputs.get(key) if isinstance(key, str) else None
    if spec is None or spec.input_type != "interpreter":
        raise _fail("The interpreter binding requires an interpreter input.", "invalid_hook_binding")
    pin = inputs.get(key)
    if pin is None:
        if strict and not spec.optional:
            raise _fail(f"Bind required input {key!r} before enabling this hook.", "missing_input")
        return None
    path, digest = (pin.get("path"), pin.get("sha256")) if isinstance(pin, dict) else (None, None)
    if not isinstance(path, str) or not path or not isinstance(digest, str) or not digest:
        raise _fail(f"Input {key!r} has no verified interpreter fingerprint.", "invalid_hook_binding")
    return {"path": path, "sha256": digest}


def _compile(
    manifest: PluginManifest,
    comp: ComponentSpec,
    files: Mapping[str, bytes],
    settings: dict[str, Any],
    inputs: dict[str, Any],
    *,
    strict: bool,
) -> dict[str, Any]:
    if comp.kind != "hook":
        raise _fail(f"Component {comp.component_id!r} is not a hook.", "invalid_hook_component")
    slots = manifest.bindings.get(comp.component_id, {})
    unknown = sorted(k for k in slots if k not in _SLOTS and not k.startswith("x-"))
    if unknown:
        raise _fail(f"Unsupported hook bindings: {', '.join(unknown)}.", "invalid_hook_binding")
    effective_id = f"{manifest.plugin_id}:{comp.component_id}"
    entry = _entry(comp, files)
    run = entry.pop("run", None)
    if not isinstance(run, dict) or run.get("type") != "script":
        raise _fail("A managed hook must use run.type 'script'.", "invalid_hook_run")
    if set(run) - {"type", "path", "args", "env", "cwd"}:
        raise _fail("A managed hook run accepts only type, path, args, env and cwd.", "invalid_hook_run")

    # The script is written once: in the native entry, or through the exec resource binding.
    base = posixpath.dirname(comp.path)
    ref = slots.get("run.path")
    if ref is not None:
        if run.get("path") or not isinstance(ref, dict) or set(ref) != {"ref"}:
            raise _fail("Write the script path once: in run.path or through the run.path binding.", "invalid_hook_path")
        resource = manifest.resources.get(ref["ref"]) if isinstance(ref["ref"], str) else None
        if resource is None or resource.kind != "exec":
            raise _fail(f"run.path must reference an exec resource, got {ref['ref']!r}.", "invalid_hook_path")
        script = _relative("", resource.path, "Resource path")
    else:
        script = _relative(base, run.get("path"), "run.path")
    digest = hashlib.sha256(_bytes(files, script, "hook script")).hexdigest()

    interpreter = _interpreter(slots.get("interpreter"), manifest, inputs, strict=strict)
    suffix = posixpath.splitext(script)[1].lower()
    direct = False
    if suffix in (".bat", ".cmd"):
        raise _fail("Windows cmd/bat hooks are not supported.", "invalid_hook_script")
    if interpreter is None and (strict or not slots.get("interpreter")) and suffix not in _KNOWN_SUFFIXES:
        if script not in manifest.executable_files:
            raise _fail(
                f"Unknown script suffix {suffix!r}; bind an interpreter or list it in executable_files.",
                "invalid_hook_script",
            )
        direct = True

    if not isinstance(run.get("args", []), list):
        raise _fail("run.args must be a list.")
    args = list(run.get("args") or [])
    if not all(isinstance(a, str) for a in args):
        raise _fail("run.args must be a list of strings.", "invalid_hook_run")
    extra = slots.get("args", [])
    if not isinstance(extra, list):
        raise _fail("The args binding must be a list.", "invalid_hook_binding")
    for index, item in enumerate(extra):
        value = _expression(item, manifest, settings, inputs, f"args[{index}]", allow_secret=False, strict=strict)
        if value is not None:
            args.append(value["value"])

    env: dict[str, dict[str, Any]] = {}
    native_env = run.get("env") or {}
    if not isinstance(native_env, dict) or not all(isinstance(v, str) for v in native_env.values()):
        raise _fail("run.env must be a string mapping.", "invalid_hook_run")
    for name, value in native_env.items():
        env[_env_name(name)] = {"value": value}
    bound_env = slots.get("env", {})
    if not isinstance(bound_env, dict):
        raise _fail("The env binding must be a mapping.", "invalid_hook_binding")
    for name, expr in bound_env.items():
        if _env_name(name) in env:
            raise _fail(f"Environment name {name!r} is set twice.", "invalid_hook_binding")
        value = _expression(expr, manifest, settings, inputs, f"env.{name}", allow_secret=True, strict=strict)
        if value is not None:
            env[name] = value
    cwd = run.get("cwd") or ""
    if not isinstance(cwd, str) or (cwd and not Path(cwd).is_absolute()):
        raise _fail("run.cwd must be an absolute path or omitted.", "invalid_hook_run")

    # Validate with the native loader, then keep the normalized entry as plain JSON.
    execution = entry.get("execution") or {}
    if not isinstance(execution, dict):
        raise _fail("Expected an execution mapping.")
    probe = {**entry, "id": effective_id, "run": {"type": "script", "path": "x"}}
    try:
        parsed = parse_hooks_dict({"version": 1, "hooks": [probe]})
    except HooksConfigError as exc:
        raise _fail(f"Invalid hook entry in {comp.path!r}: {exc}", "invalid_hook_entry") from exc
    if parsed.skipped_hooks or len(parsed.hooks) != 1:
        raise _fail(f"Invalid hook match in {comp.path!r}.", "invalid_hook_entry")
    hook = parsed.hooks[0]
    if hook.execution.detach or hook.execution.delivery != "best_effort":
        raise _fail("Detached and durable managed hooks are not supported yet.", "unsupported_hook_execution")
    if hook.execution.mode == "blocking" and hook.event in (
        *GATED_EVENTS,
        HookEvent.AFTER_TOOL_CALL,
        HookEvent.TOOL_ERROR,
    ):
        if execution.get("on_error", "block") != "block":
            raise _fail("A blocking gate must use execution.on_error 'block'.", "invalid_hook_execution")
        entry["execution"] = {**execution, "on_error": "block"}
    node = {
        "schema": _SCHEMA,
        "id": effective_id,
        "plugin_id": manifest.plugin_id,
        "component": comp.component_id,
        "data_format": comp.data_format,
        "entry": entry,
        "script": {"path": script, "sha256": digest, "direct": direct},
        "interpreter": interpreter,
        "args": args,
        "env": env,
        "cwd": cwd,
    }
    try:
        json.dumps(node, allow_nan=False)
    except TypeError, ValueError, RecursionError:
        raise _fail(f"Hook entry in {comp.path!r} is not plain data.", "invalid_hook_entry") from None
    return node


def compile_hook(
    manifest: PluginManifest,
    comp: ComponentSpec,
    files: Mapping[str, bytes],
    settings: dict[str, Any],
    inputs: dict[str, Any],
) -> dict[str, Any]:
    """The JSON-safe node saved as ``node["hook"]``. Secrets stay environment references."""
    return _compile(manifest, comp, files, settings, inputs, strict=True)


def validate_hook(manifest: PluginManifest, comp: ComponentSpec, files: Mapping[str, bytes]) -> None:
    """Static checks that need no input values (inspection before any binding exists)."""
    _compile(manifest, comp, files, {}, {}, strict=False)


# ---------------------------------------------------------------------------
# merge
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class ManagedTarget:
    """What a managed hook may start, re-verified at every dispatch."""

    plugin_id: str
    grant_id: str
    root: Path
    script: str
    script_sha256: str
    direct: bool
    interpreter: tuple[str, str] | None
    args: tuple[str, ...]
    env: tuple[tuple[str, dict[str, Any]], ...]
    cwd: str
    fallback_cwd: str
    execution_scope: str


@dataclass
class ManagedHookConfig(HookConfig):
    """A hook resolved by the managed hook manager at dispatch."""

    managed: ManagedTarget | None = None
    scope: str = "workdir"


def _node(compiled: Any) -> dict[str, Any]:
    if (
        not isinstance(compiled, dict)
        or compiled.get("schema") != _SCHEMA
        or not all(isinstance(compiled.get(k), str) and compiled[k] for k in ("id", "plugin_id", "component"))
        or not isinstance(compiled.get("entry"), dict)
        or not isinstance(compiled.get("script"), dict)
        or not isinstance(compiled["script"].get("path"), str)
        or not isinstance(compiled["script"].get("sha256"), str)
        or not isinstance(compiled.get("args"), list)
        or not all(isinstance(a, str) for a in compiled["args"])
        or not isinstance(compiled.get("env"), dict)
        or not isinstance(compiled.get("cwd", ""), str)
    ):
        raise _fail("Invalid compiled hook.", "invalid_hook_node")
    interpreter = compiled.get("interpreter")
    if interpreter is not None and not (
        isinstance(interpreter, dict)
        and isinstance(interpreter.get("path"), str)
        and isinstance(interpreter.get("sha256"), str)
    ):
        raise _fail("Invalid compiled hook interpreter.", "invalid_hook_node")
    for name, value in compiled["env"].items():
        _env_name(name)
        if not isinstance(value, dict) or not (
            (set(value) == {"value"} and isinstance(value["value"], str))
            or (
                set(value) == {"env", "prefix"}
                and isinstance(value["env"], str)
                and _ENV_NAME.fullmatch(value["env"])
                and isinstance(value["prefix"], str)
            )
        ):
            raise _fail("Invalid compiled hook environment.", "invalid_hook_node")
    return compiled


def _build(node: dict[str, Any], root: Path, grant_id: str, cwd: str) -> ManagedHookConfig:
    entry = {**node["entry"], "id": node["id"], "run": {"type": "script", "path": "x"}}
    try:
        parsed = parse_hooks_dict({"version": 1, "hooks": [entry]})
    except HooksConfigError as exc:
        raise _fail(f"Invalid compiled hook: {exc}", "invalid_hook_node") from exc
    if parsed.skipped_hooks or len(parsed.hooks) != 1:
        raise _fail("Invalid compiled hook match.", "invalid_hook_node")
    hook = parsed.hooks[0]
    if hook.execution.detach or hook.execution.delivery != "best_effort":
        raise _fail("Detached and durable managed hooks are not supported yet.", "unsupported_hook_execution")
    scope = node.get("scope", "workdir")
    if scope not in ("workdir", "user"):
        raise _fail(f"Invalid hook scope {scope!r}.", "invalid_hook_node")
    script = node["script"]
    interpreter = node.get("interpreter")
    target = ManagedTarget(
        plugin_id=node["plugin_id"],
        grant_id=grant_id,
        root=root,
        script=script["path"],
        script_sha256=script["sha256"],
        direct=bool(script.get("direct")),
        interpreter=(interpreter["path"], interpreter["sha256"]) if interpreter else None,
        args=tuple(node["args"]),
        env=tuple(node["env"].items()),
        cwd=node.get("cwd", ""),
        fallback_cwd=cwd,
        execution_scope=node["execution_scope"],
    )
    return ManagedHookConfig(
        id=hook.id,
        event=hook.event,
        # The real command is resolved only after the manager verifies the grant.
        run=HookRun(type="command", argv=["managed-hook-needs-managed-runner"]),
        execution=hook.execution,
        match=hook.match,
        enabled=hook.enabled,
        description=hook.description,
        managed=target,
        scope=scope,
    )


def _rollback_hook_ids(folder: Path, files: RollbackFiles | None) -> set[str]:
    # Preserve normal file precedence even if rollback deletes the first candidate.
    for name in HOOKS_FILE_NAMES:
        path = folder / name
        planned = files.resolve(path, for_stat=True) if files else (path, None)
        if planned is None:
            continue
        target, snapshot = planned
        if files and snapshot:
            content = files.content(snapshot)
        elif target.exists():
            content = target.read_bytes()
        else:
            continue
        source = parse_hooks_file(path, content)
        return {hook.id for hook in source.hooks}
    return set()


def check_rollback_hooks(
    hooks: list[tuple[dict[str, Any], Path, str]],
    cwd: str,
    *,
    workdir_hooks_enabled: bool,
    files: RollbackFiles | None = None,
) -> None:
    """Check the same native sources a fresh session will merge, without starting a manager."""
    if not hooks:
        return
    # SessionHookFactory skips unreadable sources independently.
    taken: set[str] = set()
    with suppress(HooksConfigError, OSError):
        taken.update(_rollback_hook_ids(get_platform().config_dir / "hooks", files))
    if workdir_hooks_enabled:
        with suppress(HooksConfigError, OSError), guard.current().workspace_reads((cwd,)):
            taken.update(_rollback_hook_ids(workdir_hooks_dir(Path(cwd)), files))
    _resolve_managed_hooks(hooks, cwd, taken)


def _resolve_managed_hooks(
    hooks: list[tuple[dict[str, Any], Path, str]], cwd: str, taken: set[str]
) -> list[ManagedHookConfig]:
    built: list[tuple[dict[str, Any], str, ManagedHookConfig]] = []
    for compiled, root, grant_id in hooks:
        node = _node(compiled)
        built.append((node, str(root), _build(node, root, grant_id, cwd)))
    built.sort(key=lambda item: item[2].scope != "workdir")  # stable: workdir first, caller order kept
    seen: dict[str, str] = {}
    managed: list[ManagedHookConfig] = []
    for node, root, hook in built:
        fingerprint = json.dumps([{k: v for k, v in node.items() if k != "scope"}, root], sort_keys=True)
        if hook.id in seen:
            if seen[hook.id] == fingerprint:
                continue  # one binding is assembled once
            raise _fail(f"Hook {hook.id!r} is bound twice with different content.", "duplicate_hook")
        if hook.id in taken:
            raise _fail(f"Hook id {hook.id!r} is already used by a native hook.", "duplicate_hook")
        seen[hook.id] = fingerprint
        managed.append(hook)
    return managed


def merge_managed_hooks(
    manager: HookManager | None,
    hooks: list[tuple[dict[str, Any], Path, str]],
    cwd: str,
    *,
    active: HookManager | None = None,
) -> HookManager | None:
    """Merge workdir native, workdir managed, user managed, then user native.

    Managed hooks of a previous merge are dropped first, so a rebuild never stacks them.
    """
    previous = manager.file if manager is not None else None
    old_managed = previous is not None and any(isinstance(h, ManagedHookConfig) for h in previous.hooks)
    if not hooks and not old_managed:
        return manager
    native = [h for h in previous.hooks if not isinstance(h, ManagedHookConfig)] if previous else []
    workdir_ids = {id(h) for h in previous.workdir.hooks} if previous and previous.workdir else set()
    managed = _resolve_managed_hooks(hooks, cwd, {h.id for h in native})
    ordered = [
        *(h for h in native if id(h) in workdir_ids),
        *(h for h in managed if h.scope == "workdir"),
        *(h for h in managed if h.scope != "workdir"),
        *(h for h in native if id(h) not in workdir_ids),
    ]
    if manager is None and not managed:
        return None
    merged = MergedHooksFile(
        workdir=previous.workdir if previous else None,
        global_=previous.global_ if previous else None,
        settings=previous.settings if previous else HookSettings(),
        hooks=ordered,
        sources=list(previous.sources) if previous else [],
    )
    hooks_dir = manager.hooks_dir if manager is not None else get_platform().config_dir / "hooks"
    failed_sources = manager.failed_sources if manager is not None else frozenset()
    # Keep in-flight hooks on a no-op reload. Managed targets include the grant and working directory.
    if (
        active is not None
        and active.file == merged
        and active.failed_sources == failed_sources
        and active.hooks_dir == hooks_dir
    ):
        return active
    result = _ManagedHookManager(file=merged, hooks_dir=hooks_dir, failed_sources=failed_sources)
    if manager is not None:
        result.carry_over(manager)
    return result


# ---------------------------------------------------------------------------
# dispatch
# ---------------------------------------------------------------------------


class _Refused(Exception):
    """The hook may not start now; the message is safe to show (no secret values)."""


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


_VERIFIED: set[tuple[Any, ...]] = set()


def _verify_effective(target: ManagedTarget) -> PluginState:
    """The grant must belong to the plugin's resolved effective activation for this directory."""
    config_dir = get_platform().config_dir
    try:
        state = load_state(config_dir)
        scope = state.resolve_scope("workdir" if target.fallback_cwd else "user", target.fallback_cwd or None)
        if scope.scope_key != target.execution_scope:
            raise _Refused("The working directory for this hook has changed.")
        key = (
            str(config_dir),
            state.generation,
            state.revision,
            scope.scope_key,
            target.plugin_id,
            target.grant_id,
        )
        if key in _VERIFIED:
            return state
        view = resolve_scope_view(config_dir, state, scope.scope_key, only_plugin=target.plugin_id, bindings_only=True)
    except (StateError, StoreCorruptionError, OSError, ValueError) as exc:
        raise _Refused("Plugin authorization could not be verified.") from exc
    for status in view.plugins:
        grants = (*status.binding_grants, *status.active_grants)
        if (
            status.plugin_id == target.plugin_id
            and status.status == "active"
            and any(g.grant_id == target.grant_id for g in grants)
        ):
            # Local or imported paths and native profiles can change without a state revision.
            if not any(status.bindings.get(field) for field in ("inputs", "mounts", "providers")):
                if len(_VERIFIED) > 64:
                    _VERIFIED.clear()
                _VERIFIED.add(key)
            return state
    raise _Refused("The plugin grant for this hook is no longer active here.")


def _authorize(target: ManagedTarget, hook: HookConfig, payload: dict[str, Any]) -> HookConfig:
    """Re-check authorization, files and references; return the plain command hook to run."""
    state = _verify_effective(target)

    try:
        real_root = Path(os.path.realpath(target.root))
        script = real_root.joinpath(*target.script.split("/"))
        if Path(os.path.realpath(script)) != script or not script.is_file() or _digest(script) != target.script_sha256:
            raise _Refused("The hook script changed after it was authorized.")
        if target.direct and not os.access(script, os.X_OK):
            raise _Refused("The hook program is not executable.")
        if target.interpreter is not None:
            interpreter = Path(target.interpreter[0])
            resolved = interpreter.resolve(strict=True)
            if not resolved.is_file() or not os.access(resolved, os.X_OK) or _digest(resolved) != target.interpreter[1]:
                raise _Refused("The hook interpreter changed after it was authorized.")
            argv = [str(interpreter), str(script)]
        elif script.suffix.lower() == ".py":
            argv = [sys.executable, str(script)]
        elif target.direct:
            argv = [str(script)]
        else:
            argv = build_script_command(script)
        if not admission_is_current(
            get_platform().config_dir, state, target.fallback_cwd or None, target.execution_scope
        ):
            raise _Refused("Plugin authorization changed while preparing the hook.")
    except (OSError, StateError, ValueError) as exc:
        raise _Refused("The hook files or authorization cannot be verified.") from exc

    env: dict[str, str] = {}
    for name, ref in target.env:
        if "value" in ref:
            env[name] = ref["value"]
            continue
        secret = os.environ.get(ref["env"])
        if not secret:
            raise _Refused(f"Environment variable {ref['env']} is not set.")
        env[name] = f"{ref['prefix']}{secret}"
    fallback = "" if payload.get("cwd") else target.fallback_cwd
    run = HookRun(type="command", argv=argv, args=list(target.args), env=env, cwd=target.cwd or fallback, bound=True)
    return HookConfig(
        id=hook.id,
        event=hook.event,
        run=run,
        execution=hook.execution,
        match=hook.match,
        enabled=hook.enabled,
        description=hook.description,
    )


class _ManagedHookManager(HookManager):
    async def _prepare_hook(self, hook: HookConfig, payload: dict[str, Any]) -> HookConfig | HookResult:
        if not isinstance(hook, ManagedHookConfig) or hook.managed is None:
            return hook
        try:
            return await asyncio.to_thread(_authorize, hook.managed, hook, payload)
        except _Refused as exc:
            return HookResult(hook_id=hook.id, exit_code=None, stderr=str(exc))

    def carry_over(self, old: HookManager) -> None:
        self.confirmations = old.confirmations
        self.trajectory_context_provider = old.trajectory_context_provider
        self.on_change = old.on_change
        if old._run_log is not None:
            self.record_runs(old._run_log, session_id=old._run_log_session_id, on_change=old._on_runs_change)


__all__ = ["ManagedHookConfig", "ManagedTarget", "compile_hook", "merge_managed_hooks", "validate_hook"]
