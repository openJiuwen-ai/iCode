"""First layer: the plugin's extension-point files name the function behind every point.

The plugin root ``__init__.py``, the entry the released iCode loads, takes the tools
registered here and registers the other points in its own code. ``load`` reads the plugin manifest
(``icode.plugin.yaml``), follows ``x-brief-integration.extension_points`` to one
folder and one YAML file per point (``tools/brief.yaml``, ``hooks/brief.yaml``, …), imports each named function and registers it in file order.
A manifest or point file that is incomplete, names an unknown key or a function
that does not exist, or disagrees with ``components.extension/brief.exports``
fails the whole load: iCode then reports the extension unavailable instead of
running half of it.

Call paths are ``adapters.<module>:<attribute>``, relative to the extension
component (scripts/brief/ in the plugin package). They resolve against this
module's own package, which is the adapters package in the plugin and
``brief.adapters.icode`` in the source tree.
"""

from __future__ import annotations

import importlib
import importlib.util
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

import yaml

from chrys.extensions import Extension

MANIFEST = "icode.plugin.yaml"
# Each point file's top-level keys; "host_wiring" marks a point iCode has no public seam for yet.
POINT_KEYS = {
    "tools": ({"tools"}, set()),
    "hooks": ({"after_tool", "on_tool_result", "before_model", "after_model"}, set()),
    "contexts": ({"contexts"}, set()),
    "runtime": ({"runtime", "call", "delivery", "capture"}, {"host_wiring"}),
    "model": ({"call"}, set()),
    "ui": ({"commands", "dispatch"}, {"host_wiring"}),
}
ADAPTERS = __package__


class ManifestError(ValueError):
    """The manifest or an extension-point file cannot drive registration."""


class _UniqueKeyLoader(yaml.SafeLoader):
    def construct_mapping(self, node: yaml.MappingNode, deep: bool = False) -> dict[Any, Any]:
        keys = [self.construct_object(key, deep=deep) for key, _ in node.value]
        duplicates = sorted({str(key) for key in keys if keys.count(key) > 1})
        if duplicates:
            raise ManifestError(f"Duplicate keys: {', '.join(duplicates)}")
        return super().construct_mapping(node, deep=deep)


@dataclass(frozen=True, slots=True)
class Entry:
    """What the extension entry exports to iCode."""

    extension: Extension
    prepare: Callable[..., Any]
    command_definitions: Callable[..., Any]
    dispatch: Callable[..., Any]


def _split(ref: object) -> tuple[str, str]:
    module, _, attribute = ref.partition(":") if isinstance(ref, str) else ("", "", "")
    if not module.startswith("adapters.") or not attribute:
        raise ManifestError(f"call must be 'adapters.<module>:<attribute>', got {ref!r}")
    return f"{ADAPTERS}.{module.removeprefix('adapters.')}", attribute


def resolve(ref: object) -> Any:
    """Import ``adapters.<module>:<attribute>`` from this plugin's adapters package."""
    module, attribute = _split(ref)
    try:
        return getattr(importlib.import_module(module), attribute)
    except (ImportError, AttributeError) as exc:
        raise ManifestError(f"Cannot resolve {ref!r}") from exc


def _deferred(ref: object) -> Callable[..., Any]:
    """Resolve on first call: UI modules import Textual, which headless and ACP runs never load."""
    module, _ = _split(ref)
    if importlib.util.find_spec(module) is None:
        raise ManifestError(f"Cannot resolve {ref!r}")

    def call(*args: Any, **kwargs: Any) -> Any:
        return resolve(ref)(*args, **kwargs)

    return call


def _mapping(value: object, where: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ManifestError(f"{where} must be a mapping")
    return value


def _spec(value: object, where: str, options: frozenset[str] = frozenset()) -> dict[str, Any]:
    if not isinstance(value, dict) or "call" not in value or set(value) - options - {"call"}:
        allowed = ", ".join(sorted({"call", *options}))
        raise ManifestError(f"{where} must be a mapping with call and only: {allowed}")
    return value


def read(path: Path) -> dict[str, Any]:
    """Safe-parse one YAML file, refusing duplicate keys."""
    with path.open(encoding="utf-8") as stream:
        return _mapping(yaml.load(stream, Loader=_UniqueKeyLoader), str(path))


def read_plugin(root: Path) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """The manifest at *root* and each extension-point file it names, checked for shape."""
    manifest = read(root / MANIFEST)
    try:
        table = _mapping(manifest["x-brief-integration"]["extension_points"], "extension_points")
        wiring = manifest["x-brief-integration"]["requires_host_wiring"]
    except (KeyError, TypeError) as exc:
        raise ManifestError("Manifest lacks x-brief-integration.extension_points or requires_host_wiring") from exc
    if set(table) != set(POINT_KEYS):
        raise ManifestError(f"extension_points must name exactly: {', '.join(sorted(POINT_KEYS))}")
    points = {}
    base = root.resolve()
    for point, relative in table.items():
        path = (root / str(relative)).resolve()
        if not isinstance(relative, str) or Path(relative).is_absolute() or not path.is_relative_to(base):
            raise ManifestError(f"extension_points.{point} must be a path inside the plugin root")
        if not path.is_file():
            raise ManifestError(f"extension_points.{point}: {relative} does not exist")
        data = read(path)
        required, optional = POINT_KEYS[point]
        if not required <= set(data) or set(data) - required - optional:
            raise ManifestError(f"{relative} must hold {', '.join(sorted(required))} and only: host_wiring")
        points[point] = data
    declared = {point for point, data in points.items() if "host_wiring" in data}
    if not isinstance(wiring, list) or set(wiring) != declared:
        raise ManifestError("requires_host_wiring must list exactly the points whose file declares host_wiring")
    return manifest, points


def load_tools(root: Path) -> Extension:
    """Register only the tools used by the released host entry."""
    return _tools(*read_plugin(root))


def _tools(manifest: dict, points: dict) -> Extension:
    try:
        exports = manifest["components"]["extension/brief"]["exports"]["tools"]
    except (KeyError, TypeError) as exc:
        raise ManifestError("Manifest lacks the extension's tool exports") from exc

    extension = Extension()
    tools = _mapping(points["tools"]["tools"], "tools")
    if list(tools) != exports:
        raise ManifestError("The tools point file must list the exported tools, in the same order")
    for name, value in tools.items():
        spec = _spec(value, f"tools.{name}", frozenset({"requires_approval", "max_result_tokens"}))
        options = {key: spec[key] for key in ("requires_approval", "max_result_tokens") if key in spec}
        extension.tool(name=name, **options)(resolve(spec["call"]))
    return extension


def load(root: Path) -> Entry:
    """Compatibility entry for hosts that wire each point themselves."""
    manifest, points = read_plugin(root)
    extension = _tools(manifest, points)
    for name, value in _mapping(points["contexts"]["contexts"], "contexts").items():
        spec = _spec(value, f"contexts.{name}", frozenset({"timeout"}))
        extension.context(name=name, **{k: spec[k] for k in ("timeout",) if k in spec})(resolve(spec["call"]))
    hooks = points["hooks"]["after_tool"]
    if not isinstance(hooks, list):
        raise ManifestError("The hooks point file's after_tool must be a list")
    for index, value in enumerate(hooks):
        spec = _spec(value, f"after_tool[{index}]", frozenset({"timeout"}))
        extension.after_tool(**{k: spec[k] for k in ("timeout",) if k in spec})(resolve(spec["call"]))

    runtime = points["runtime"]
    extension.runtime(resolve(_spec(runtime["runtime"], "runtime.runtime")["call"]))
    extension.before_model(resolve(_spec(points["hooks"]["before_model"], "hooks.before_model")["call"]))
    extension.after_model(resolve(_spec(points["hooks"]["after_model"], "hooks.after_model")["call"]))
    prepare = partial(
        resolve(runtime["call"]),
        model_factory=resolve(points["model"]["call"]),
        delivery_factory=resolve(_spec(runtime["delivery"], "runtime.delivery")["call"]),
        capture_factory=resolve(_spec(runtime["capture"], "runtime.capture")["call"]),
    )
    extension.on_tool_result(resolve(_spec(points["hooks"]["on_tool_result"], "hooks.on_tool_result")["call"]))
    ui = points["ui"]
    return Entry(
        extension=extension,
        prepare=prepare,
        command_definitions=_deferred(_spec(ui["commands"], "ui.commands")["call"]),
        dispatch=_deferred(_spec(ui["dispatch"], "ui.dispatch")["call"]),
    )
