# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Import approved host extensions once, from the same bytes that passed tree verification."""

from __future__ import annotations

import asyncio
import importlib
import importlib.abc
import importlib.util
import re
import sys
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from chrys.extensions import Extension, HistoryChange, ModelReply, ModelRequest, ObservedResult, UserInput
from chrys.foundation.models.plugins import path_safe_key
from chrys.foundation.platform import get_platform
from chrys.service.plugins.store import PluginStore

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping, Sequence
    from types import ModuleType

    from chrys.extensions import Observation, ObserverDeclaration
    from chrys.service.plugins.manifest import ComponentSpec, PluginManifest
    from chrys.service.plugins.state import InstallationRecord

_EVENTS: dict[type[Observation], str] = {
    ModelRequest: "before_model",
    ModelReply: "after_model",
    UserInput: "on_user_input",
    ObservedResult: "on_tool_result",
    HistoryChange: "on_history_change",
}
_LISTS = {"tools", "contexts", "before_tool_hooks", "after_tool_hooks", "observers"}


def extension_problem(manifest: PluginManifest, comp: ComponentSpec, files: Mapping[str, bytes]) -> str:
    if comp.runtime != "host" or type(comp.raw.get("uses_model", False)) is not bool:
        return "Expected runtime: host and a boolean uses_model."
    if any(manifest.inputs[key].input_type != "path" for key in comp.inputs):
        return "Host extensions accept only path inputs."
    if _entry(comp.path) not in files:
        return f"Missing Python entry for {comp.component_id}."
    exports = comp.exports
    if (
        exports is None
        or set(exports) - _LISTS - {"runtime"}
        or exports.get("runtime", "build") not in ("build", "session")
    ):
        return "Declare supported extension exports before enabling."
    for key in _LISTS:
        names = exports.get(key, [])
        if (
            not isinstance(names, list)
            or not all(isinstance(name, str) and name for name in names)
            or len(names) != len(set(names))
        ):
            return f"Invalid exports.{key}."
    if exports.get("runtime") == "session" and exports.get("observers"):
        return "Session runtimes cannot declare observers."
    if set(exports.get("observers", [])) - set(_EVENTS.values()):
        return "Unsupported extension observer."
    return ""


def _entry(path: str) -> str:
    return path if path.endswith(".py") else path + "/__init__.py"


def observer_events(observers: Sequence[ObserverDeclaration]) -> list[str]:
    return list(dict.fromkeys(_EVENTS[o.event] for o in observers))


def _verify(extension: Extension, exports: dict[str, Any]) -> None:
    actual = {
        "tools": [tool.name for tool in extension.tools],
        "contexts": [ctx.name for ctx in extension.contexts],
        "before_tool_hooks": [hook.name for hook in extension.before_tool_hooks],
        "after_tool_hooks": [hook.name for hook in extension.after_tool_hooks],
        "observers": observer_events(extension.observers),
    }
    for key, names in actual.items():
        if sorted(names) != sorted(exports.get(key, [])):
            raise ValueError(f"Declared exports.{key} does not match the extension.")
    factory = extension.runtime_factory
    if exports.get("runtime") != (factory.scope if factory else None):
        raise ValueError("Declared runtime does not match the extension.")


@dataclass(frozen=True, slots=True)
class ManagedExtension:
    plugin_id: str
    origin: str
    revision: str
    tree: str
    component: str
    path: str
    binding: str
    authorization: str
    partition: str
    data_format: str
    settings: dict[str, Any]
    inputs: dict[str, str]
    exports: dict[str, Any]
    optional: bool
    uses_model: bool
    instance_id: str = ""
    resources: dict[str, Path] = field(default_factory=dict)
    session_key: str = ""

    @property
    def id(self) -> str:
        # A native extension id can never address a managed checkpoint.
        return f"{self.plugin_id}:{self.component}@{self.binding}"

    @property
    def slug(self) -> str:
        label = re.sub("[^a-z0-9_]", "_", self.component.split("/", 1)[1].lower())[:36]
        return path_safe_key([self.plugin_id, self.origin, self.component], prefix=f"p_{label}_")


class _Source(importlib.abc.Loader):
    def __init__(self, path: Path, data: bytes):
        self.path = path
        self.data = data

    def exec_module(self, module: ModuleType) -> None:
        module.__file__ = str(self.path)
        exec(compile(self.data, str(self.path), "exec", dont_inherit=True), vars(module))  # noqa: S102 - authorized host module


class _Package(importlib.abc.MetaPathFinder):
    """Keep relative imports (including lazy imports) inside the verified Python package."""

    def __init__(self, name: str, root: Path, entry: str, files: dict[str, bytes]):
        self.name = name
        self.root = root
        self.entry = entry
        directory = entry.removesuffix("__init__.py")
        self.sources = {k: v for k, v in files.items() if k.startswith(directory) and k.endswith(".py")}

    def find_spec(self, fullname: str, path: Any = None, target: Any = None):
        if fullname == self.name:
            candidates = [self.entry]
        elif fullname.startswith(self.name + "."):
            base = self.entry.removesuffix("__init__.py") + fullname[len(self.name) + 1 :].replace(".", "/")
            candidates = [base + "/__init__.py", base + ".py"]
        else:
            return None
        for candidate in candidates:
            if candidate in self.sources:
                loader = _Source(self.root / candidate, self.sources[candidate])
                return importlib.util.spec_from_loader(
                    fullname, loader, is_package=Path(candidate).name == "__init__.py"
                )
        return None


_lock = threading.Lock()
_revisions: dict[tuple[str, str], tuple[str, str]] = {}
_modules: dict[tuple[str, str, str], Extension | str] = {}


def _import(item: ManagedExtension, root: Path, files: dict[str, bytes]) -> Extension | str:
    key = (item.plugin_id, item.origin, item.component)
    name = path_safe_key(key, prefix="_icode_plugin_")
    package = _Package(name, root, _entry(item.path), files)
    sys.meta_path.append(package)
    try:
        module = importlib.import_module(name)
        value = module.extension
        if not isinstance(value, Extension):
            raise TypeError("Expected an Extension.")
        _verify(value, item.exports)
        return value
    except (Exception, SystemExit) as exc:
        sys.meta_path.remove(package)
        return f"{type(exc).__name__}: {exc}"


def check_loaded_extensions(items: Sequence[ManagedExtension], *, other_tools: Iterable[str] = ()) -> None:
    """Check one consumer's extension bindings without importing plugin code."""
    if not items:
        return
    from chrys.service.tools.names import chrys_reserved_tool_names

    taken = chrys_reserved_tool_names().union(other_tools)
    with _lock:
        _check_revisions(items)
        for item in items:
            loaded = _modules.get((item.plugin_id, item.origin, item.component))
            if isinstance(loaded, str):
                if item.optional:
                    continue
                raise ValueError(f"Cannot load {item.id}: {loaded}")
            # Even optional extensions must yield unique names if they load.
            names = item.exports.get("tools", ())
            if clashes := sorted(taken.intersection(names)):
                raise ValueError(f"Tool names from {item.id} already in use: {', '.join(clashes)}.")
            taken.update(names)


def extension_requires_restart(plugin_id: str, origin: str, revision: str, tree: str) -> bool:
    """Each imported source keeps one revision for the lifetime of the process."""
    loaded = _revisions.get((plugin_id, origin))
    return loaded is not None and loaded != (revision, tree)


def extension_load_issue(installation: InstallationRecord, *components: str) -> Literal["restart", "failed"] | None:
    """Report known failures in this process without importing the extension."""
    pid, origin = installation.plugin_id, installation.origin.canonical
    with _lock:
        if extension_requires_restart(pid, origin, installation.revision, installation.tree_sha256):
            return "restart"
        if any(isinstance(_modules.get((pid, origin, ref)), str) for ref in components):
            return "failed"
    return None


def _check_revisions(items: Sequence[ManagedExtension]) -> None:
    for item in items:
        if extension_requires_restart(item.plugin_id, item.origin, item.revision, item.tree):
            raise ValueError(f"{item.plugin_id} already loaded at another revision. Restart iCode.")


def _prepare(items: Sequence[ManagedExtension], cwd: str, cancelled: threading.Event, *, workflow: bool) -> None:
    from chrys.service.plugins.runtime import read_catalog

    with _lock:
        _check_revisions(items)
        for item in items:
            key = (item.plugin_id, item.origin, item.component)
            if key in _modules:
                continue
            if cancelled.is_set():
                return
            root, files = PluginStore(get_platform().config_dir).read_verified_tree(item.tree)
            current = read_catalog(cwd, workflow=workflow, required=True)
            if not any(item in entries for entries in current.extensions.values()):
                raise ValueError("Plugin authorization changed before import. Reload the agent.")
            if cancelled.is_set():
                return
            _revisions[(item.plugin_id, item.origin)] = (item.revision, item.tree)
            _modules[key] = _import(item, root, files)


async def prepare_extensions(items: Sequence[ManagedExtension], cwd: str, *, workflow: bool = False) -> None:
    if not items:
        return
    cancelled = threading.Event()
    try:
        await asyncio.to_thread(_prepare, items, cwd, cancelled, workflow=workflow)
    finally:
        cancelled.set()


def prepared_extension(item: ManagedExtension) -> Extension | str:
    return _modules[(item.plugin_id, item.origin, item.component)]
