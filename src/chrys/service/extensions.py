# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Python extensions: finding, importing and binding them.

An extension is a :class:`chrys.extensions.Extension` named ``extension`` in a
module installed one of two ways: an installed distribution's
``chrys.extensions`` entry point, whose name is the extension id, or
``<config_dir>/extensions/<id>.py`` (or ``<id>/__init__.py``). Finding
extensions reads entry point metadata, file names and module docstrings
(parsed, never run). An extension's code is imported the first time a build
enables it, off the event loop and once per process, so a changed extension
takes effect after a restart. An id that two sources claim is a conflict:
neither loads.

:func:`bind_extension` binds everything an extension declares for one agent
build. Each declared tool becomes a ``FunctionTool`` of kind ``extension.<id>``
carrying the tool's own approval declaration. The binder
passes the kernel's validated arguments through unchanged, adds the
``ToolContext``, turns a ``ToolError`` into ``tool_error`` and bounds the result
text as MCP results are. Each declared context becomes a :class:`BoundContext`
that the agent's reminder middleware asks once per turn
(``reminders/extension_context.py``), and each tool hook a
:class:`BoundToolHook` the tool middlewares run
(``agent_middleware/events/extension_hooks.py``).
"""

from __future__ import annotations

import ast
import asyncio
import importlib.metadata
import importlib.util
import logging
import sys
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from chrys.extensions import Extension, ToolContext, ToolError, TurnContext
from chrys.foundation.branding import APP_DISPLAY_NAME
from chrys.foundation.events.types import RuntimeExtensionDetails, Warning
from chrys.foundation.i18n import msg
from chrys.foundation.models.invocations import current_invocation_origin
from chrys.foundation.platform import get_platform
from chrys.foundation.tool_kinds import EXTENSION_ID_PATTERN, extension_kind
from chrys.service.extension_callbacks import extension_callback
from chrys.service.extension_model import model_context
from chrys.service.extension_runtime import BoundRuntime

if TYPE_CHECKING:
    from chrys.extensions import ContextDeclaration, ToolDeclaration, ToolHookDeclaration
    from chrys.kernel import FunctionTool
    from chrys.service.plugins.managed_extensions import ManagedExtension
    from chrys.service.tools.packs import ToolBuild

logger = logging.getLogger(__name__)

ENTRY_POINT_GROUP = "chrys.extensions"
EXTENSIONS_DIR_NAME = "extensions"
"""``<config_dir>/extensions``: the user's own extension files."""
EXTENSION_DATA_DIR_NAME = "extension-data"
"""Each extension's private folder lives at ``<config_dir or session dir>/extension-data/<id>``."""
EXTENSION_CATALOG_PREFIX = "extension."
"""An extension context's reminder record name is ``extension.<id>.<name>``."""

_EXTENSION_CONTEXT_FAILED = msg(
    "builder.extension_context_failed",
    fallback="Agent {agent} goes without context {context} from extension {extension}: {reason}",
)

_SPILL_PREFIX = "extension"


@dataclass(frozen=True, slots=True)
class ExtensionSource:
    """Where one extension is installed; finding it ran none of its code."""

    id: str
    origin: Literal["distribution", "file"]
    location: str
    """The distribution's name and version, or the extension's file or folder."""
    summary: str
    """The distribution's summary, or the first line of the module's docstring."""
    entry_point: importlib.metadata.EntryPoint | None = None
    path: Path | None = None
    """The module a file extension runs: ``<id>.py`` or ``<id>/__init__.py``."""


@dataclass(frozen=True, slots=True)
class ExtensionCatalog:
    """The extensions this process can load."""

    sources: dict[str, ExtensionSource]
    conflicts: dict[str, tuple[ExtensionSource, ...]]
    """Ids more than one source claims; none of the copies loads."""
    skipped: tuple[str, ...] = ()
    """Why entries were not offered (an invalid or first-party id), as log text."""


@dataclass(frozen=True, slots=True)
class LoadedExtension:
    """One enabled extension's import: what it declares, or why it cannot load."""

    id: str
    extension: Extension | None
    problem: str = ""


def user_extensions_dir() -> Path:
    """The folder the user's own extension files live in."""
    return get_platform().config_dir / EXTENSIONS_DIR_NAME


def discover_extensions(extensions_dir: Path | None = None) -> ExtensionCatalog:
    """Find the installed extensions without importing any; it reads files, so run it off the event loop."""
    from chrys.service.tools.packs import BUILTIN_PACK_IDS

    found: dict[str, list[ExtensionSource]] = {}
    skipped: list[str] = []
    for source in (*_distribution_extensions(), *_file_extensions(extensions_dir or user_extensions_dir(), skipped)):
        if not EXTENSION_ID_PATTERN.fullmatch(source.id):
            skipped.append(
                f"{source.location}: extension id {source.id!r} must be lowercase letters, digits and '_', "
                "starting with a letter"
            )
        elif source.id in BUILTIN_PACK_IDS:
            skipped.append(
                f"{source.location}: {source.id!r} is the name of one of {APP_DISPLAY_NAME}'s own tool categories"
            )
        else:
            found.setdefault(source.id, []).append(source)
    for problem in skipped:
        logger.warning("Skipping extension %s", problem)
    return ExtensionCatalog(
        sources={extension_id: copies[0] for extension_id, copies in found.items() if len(copies) == 1},
        conflicts={extension_id: tuple(copies) for extension_id, copies in found.items() if len(copies) > 1},
        skipped=tuple(skipped),
    )


def _distribution_extensions() -> list[ExtensionSource]:
    sources: list[ExtensionSource] = []
    for entry_point in importlib.metadata.entry_points(group=ENTRY_POINT_GROUP):
        dist = entry_point.dist
        name = dist.name if dist is not None else entry_point.value
        version = dist.version if dist is not None else ""
        summary = (dist.metadata.get("Summary") or "") if dist is not None else ""
        sources.append(
            ExtensionSource(
                id=entry_point.name,
                origin="distribution",
                location=f"{name} {version}".strip(),
                summary=summary,
                entry_point=entry_point,
            )
        )
    return sources


def _file_extensions(extensions_dir: Path, skipped: list[str]) -> list[ExtensionSource]:
    try:
        entries = sorted(extensions_dir.iterdir()) if extensions_dir.is_dir() else []
    except OSError as exc:
        skipped.append(f"{extensions_dir}: the folder cannot be read ({exc})")
        return []
    sources: list[ExtensionSource] = []
    for entry in entries:
        if entry.name.startswith(("_", ".")):
            continue
        if entry.suffix == ".py" and entry.is_file():
            extension_id, module = entry.stem, entry
        elif entry.is_dir() and (entry / "__init__.py").is_file():
            extension_id, module = entry.name, entry / "__init__.py"
        else:
            continue
        sources.append(
            ExtensionSource(
                id=extension_id, origin="file", location=str(entry), summary=_docstring_summary(module), path=module
            )
        )
    return sources


def _docstring_summary(module: Path) -> str:
    try:
        docstring = ast.get_docstring(ast.parse(module.read_text(encoding="utf-8")))
    except OSError, SyntaxError, UnicodeDecodeError, ValueError:
        return ""
    return docstring.strip().splitlines()[0] if docstring and docstring.strip() else ""


_import_lock = threading.Lock()
_imported: dict[tuple[str, str, str], Extension | str] = {}
"""Each source's import, or why it failed, for the life of the process."""


async def load_extensions(extension_ids: Sequence[str]) -> list[LoadedExtension]:
    """Import the listed extensions, in order, off the event loop; one that cannot load says why."""
    return await asyncio.to_thread(_load_extensions, list(dict.fromkeys(extension_ids)))


def _load_extensions(extension_ids: list[str]) -> list[LoadedExtension]:
    catalog = discover_extensions()
    loaded: list[LoadedExtension] = []
    for extension_id in extension_ids:
        source = catalog.sources.get(extension_id)
        if source is None:
            copies = catalog.conflicts.get(extension_id)
            problem = (
                f"it is installed more than once ({'; '.join(copy.location for copy in copies)})"
                if copies
                else "it is not installed"
            )
            loaded.append(LoadedExtension(extension_id, None, problem))
            continue
        result = _import(source)
        loaded.append(
            LoadedExtension(extension_id, result)
            if isinstance(result, Extension)
            else LoadedExtension(extension_id, None, result)
        )
    return loaded


def _import(source: ExtensionSource) -> Extension | str:
    key = (source.id, source.origin, source.location)
    with _import_lock:
        if (cached := _imported.get(key)) is None:
            try:
                cached = _import_uncached(source)
            except (Exception, SystemExit) as exc:
                logger.warning("Extension %s (%s) failed to import", source.id, source.location, exc_info=True)
                cached = f"importing it failed: {type(exc).__name__}: {exc}"
            _imported[key] = cached
        return cached


def _import_uncached(source: ExtensionSource) -> Extension:
    if source.entry_point is not None:
        value = source.entry_point.load()
    elif source.path is not None:
        value = _exec_file_extension(source.id, source.path)
    else:
        raise RuntimeError("the extension names no module")
    if not isinstance(value, Extension):
        raise TypeError(f"it must provide 'extension = Extension()', not a {type(value).__name__}")
    return value


def _exec_file_extension(extension_id: str, module_path: Path) -> object:
    name = f"_chrys_extension_{extension_id}"
    package_dir = [str(module_path.parent)] if module_path.name == "__init__.py" else None
    spec = importlib.util.spec_from_file_location(name, module_path, submodule_search_locations=package_dir)
    if spec is None or spec.loader is None:
        raise ImportError(f"{module_path} cannot be loaded as a module")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return vars(module).get("extension")


@dataclass(frozen=True, slots=True)
class BoundContext:
    """One ``@extension.context`` function, bound for one agent build."""

    extension_id: str
    declaration: ContextDeclaration
    agent_name: str
    session_id: str | None
    turn_context: Callable[[str], TurnContext]
    """The ``TurnContext`` for a turn, given its prompt."""

    @property
    def catalog_name(self) -> str:
        """The name the agent's reminders record its text under, kept in saved sessions."""
        return f"{EXTENSION_CATALOG_PREFIX}{self.extension_id}.{self.declaration.name}"


@dataclass(frozen=True, slots=True)
class BoundToolHook:
    """One ``@extension.before_tool`` or ``@extension.after_tool`` function, bound for one agent build."""

    extension_id: str
    declaration: ToolHookDeclaration
    tool_context: Callable[[], ToolContext]
    """Snapshot the current invocation with this extension's folders for one hook call."""


@dataclass(frozen=True, slots=True)
class BoundExtension:
    """What one extension gives one agent build, each part in declaration order."""

    tools: list[FunctionTool]
    contexts: list[BoundContext]
    before_tool_hooks: list[BoundToolHook]
    after_tool_hooks: list[BoundToolHook]
    runtime: BoundRuntime | None = None
    managed: ManagedExtension | None = None

    @property
    def details(self) -> RuntimeExtensionDetails:
        """What the runtime details dialog lists for it."""
        from chrys.service.plugins.managed_extensions import observer_events

        return RuntimeExtensionDetails(
            observers=observer_events(self.runtime.observers) if self.runtime else [],
            runtime=self.runtime.declaration.scope if self.runtime and self.runtime.declaration else "",
            binding_id=self.managed.binding if self.managed else None,
            instance_id=self.managed.instance_id if self.managed else "",
            uses_model=self.managed.uses_model if self.managed else None,
            tools=[tool.name for tool in self.tools],
            contexts=[context.declaration.name for context in self.contexts],
            before_tool_hooks=[hook.declaration.name for hook in self.before_tool_hooks],
            after_tool_hooks=[hook.declaration.name for hook in self.after_tool_hooks],
        )


def bind_extension(
    extension_id: str, extension: Extension, build: ToolBuild, *, managed: ManagedExtension | None = None
) -> BoundExtension:
    """Everything the extension declares, bound for one agent build."""
    fields = _context_fields(extension_id, build, managed)
    runtime = None
    factory = extension.runtime_factory
    if factory and factory.scope == "session" and (not managed or extension.observers):
        raise ValueError("Session runtimes require a managed extension without observers.")
    if factory is not None or extension.observers:
        runtime = BoundRuntime(
            extension_id,
            factory,
            context=ToolContext(**fields),
            observers=extension.observers,
            required=bool(
                extension.before_tool_hooks or extension.after_tool_hooks or (managed and not managed.optional)
            ),
            tool_names=tuple(tool.name for tool in extension.tools),
            authorization=managed.authorization if managed else "",
            session_key=managed.session_key if managed else "",
            resource_id=f"{managed.slug}:{managed.instance_id}" if managed and managed.session_key else "",
        )

    def invocation_fields() -> dict[str, Any]:
        origin = current_invocation_origin.get()
        return {
            **fields,
            "runtime": runtime.instance() if runtime is not None else None,
            "invocation_type": origin.kind if origin else None,
            "invocation_id": origin.invocation_id if origin else None,
        }

    def turn_context(prompt: str) -> TurnContext:
        return TurnContext(prompt=prompt, **invocation_fields())

    def tool_context() -> ToolContext:
        return ToolContext(**invocation_fields())

    tools = [_bind(extension_id, declaration, tool_context, build.session_dir) for declaration in extension.tools]
    if managed:
        from chrys.foundation.tool_call_context import set_tool_context
        from chrys.foundation.tool_kinds import set_tool_kind

        for tool in tools:
            set_tool_context(tool, {"plugin_binding": managed.binding})
            set_tool_kind(tool, extension_kind(managed.slug))
    return BoundExtension(
        managed=managed,
        runtime=runtime,
        tools=tools,
        contexts=[
            BoundContext(extension_id, declaration, build.agent_name, build.session_id or None, turn_context)
            for declaration in extension.contexts
        ],
        before_tool_hooks=[
            BoundToolHook(extension_id, declaration, tool_context) for declaration in extension.before_tool_hooks
        ],
        after_tool_hooks=[
            BoundToolHook(extension_id, declaration, tool_context) for declaration in extension.after_tool_hooks
        ],
    )


def context_failed_warning(context: BoundContext, reason: str) -> Warning:
    """The warning that one of an agent's extension contexts gave nothing this turn because it failed."""
    name = context.declaration.name
    message = f"Agent {context.agent_name} goes without context {name} from extension {context.extension_id}: {reason}"
    return Warning(
        code="extension_context_failed",
        message=message,
        display_message=_EXTENSION_CONTEXT_FAILED.bind(
            agent=context.agent_name, context=name, extension=context.extension_id, reason=reason
        ),
        session_id=context.session_id,
    )


def _context_fields(extension_id: str, build: ToolBuild, managed: ManagedExtension | None = None) -> dict[str, Any]:
    """What the extension's ``ToolContext`` and ``TurnContext`` say about the build."""
    runtime = build.runtime
    folders = tuple(Path(path) for path in dict.fromkeys([runtime.cwd, *(wd.path for wd in runtime.working_dirs)]))
    data_path = Path(".managed") / managed.partition if managed else Path(extension_id)
    return {
        "binding_id": managed.binding if managed else None,
        "settings": managed.settings if managed else {},
        "_resources": managed.resources if managed else {},
        "inputs": managed.inputs if managed else {},
        "data_format": managed.data_format if managed else None,
        "_uses_model": managed.uses_model if managed else True,
        "model_capabilities": frozenset({"vision"}) if build.vision else frozenset(),
        "cwd": folders[0],
        "workspace_dirs": folders,
        "agent_name": build.agent_name,
        "caller_name": build.caller_name if build.caller_name is not None else build.agent_name,
        "session_id": build.session_id or None,
        "_data_dir": partial(_private_dir, get_platform().config_dir / EXTENSION_DATA_DIR_NAME / data_path),
        "_session_data_dir": (
            partial(_private_dir, build.session_dir / EXTENSION_DATA_DIR_NAME / data_path)
            if build.session_dir is not None
            else _no_dir
        ),
    }


def _private_dir(path: Path) -> Path:
    from chrys.foundation.trajectory.keys import ensure_owner_only_directory

    ensure_owner_only_directory(path)
    return path


def _no_dir() -> None:
    return None


def _bind(
    extension_id: str,
    declaration: ToolDeclaration,
    context: Callable[[], ToolContext],
    spill_dir: Path | None,
) -> FunctionTool:
    from chrys.extensions import ToolOutput
    from chrys.foundation.platform.files import surrogate_safe_text
    from chrys.foundation.text.images import ImageProcessingError, validate_tool_output_images
    from chrys.foundation.text.model_json import model_json
    from chrys.foundation.tool_approval import declare_requires_approval
    from chrys.foundation.tool_kinds import set_tool_kind
    from chrys.foundation.tool_result_metadata import REJECTION_ERROR_KINDS
    from chrys.kernel import Content, tool
    from chrys.kernel.tools import SyncToolCancelledAfterCompletion
    from chrys.service.tools.result_metadata import INVALID_TOOL_OUTPUT_KEY, tool_error, tool_result_metadata
    from chrys.service.tools.spill import bound_result_text_deferred as bound_result_text

    func = declaration.func
    context_parameter = declaration.context_parameter
    budget = declaration.max_result_tokens

    async def call(**arguments: Any) -> str | list[Content]:
        try:
            with extension_callback():
                if context_parameter is None:
                    result = await func(**arguments)
                else:
                    with model_context(context(), extension_id, "tool") as ctx:
                        arguments[context_parameter] = ctx
                        result = await func(**arguments)
        except ToolError as exc:
            kind = str(exc.code) or "tool_error"
            if kind in REJECTION_ERROR_KINDS:
                text = tool_error("tool_error", str(exc.message), code=kind)
            else:
                text = tool_error(kind, str(exc.message))
        else:
            if isinstance(result, ToolOutput):
                return await _structured_result(result, budget, spill_dir)
            # A lone surrogate (a POSIX file name that is not UTF-8) cannot be sent to the model as is.
            text = (
                surrogate_safe_text(result) if isinstance(result, str) else "" if result is None else model_json(result)
            )
        return await bound_result_text(text, budget, spill_dir, _SPILL_PREFIX) if budget else text

    async def _structured_result(output: ToolOutput, budget: int, spill_dir: Path | None) -> str | list[Content]:
        # The tool already ran, so a bad image says only that; its details stay out of what the model reads.
        try:
            images = await asyncio.to_thread(validate_tool_output_images, output.images) if output.images else ()
        except ImageProcessingError:
            if (metadata := tool_result_metadata.get()) is not None:
                metadata[INVALID_TOOL_OUTPUT_KEY] = True
            return tool_error(
                "invalid_tool_output",
                "the tool returned an invalid image result; the action may have run, so check its state before retrying",
            )
        attachments = [
            Content.from_data(
                data=image.data,
                media_type=image.media_type,
                additional_properties={
                    "width": image.width,
                    "height": image.height,
                    "size": image.size,
                    "extension_image": True,
                },
            )
            for image in images
        ]
        text = surrogate_safe_text(output.text)
        if budget and text:
            try:
                text = await bound_result_text(text, budget, spill_dir, _SPILL_PREFIX)
            except SyncToolCancelledAfterCompletion as exc:
                # The journal needs the full completed result, including validated images.
                if attachments:
                    exc.completed_result = [Content.from_text(exc.completed_result), *attachments]
                raise
        if not attachments:
            return text
        return [Content.from_text(text), *attachments] if text else attachments

    # The kernel builds the tool's schema and argument model from these.
    vars(call)["__signature__"] = declaration.signature
    call.__annotations__ = {
        **{parameter.name: parameter.annotation for parameter in declaration.signature.parameters.values()},
        "return": str,
    }
    bound = tool(call, name=declaration.name, description=declaration.description)
    set_tool_kind(bound, extension_kind(extension_id))
    if declaration.requires_approval:
        declare_requires_approval(bound)
    return bound
