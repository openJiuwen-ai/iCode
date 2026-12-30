"""Context point: the per-turn note on what Brief is and how to use it, and the user's original text.

iCode calls brief_tools at the start of each turn. prepare wraps it so the
turn's original user text reaches capture_user_input first. Exact, installed
prompt-shortcut operations stay out of task extraction (task_input).
"""

from __future__ import annotations

import re
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING

import yaml

from chrys.extensions import TurnContext
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.service.prompt_shortcuts.shell import shell_commands

from .session.scope import is_non_main_invocation

if TYPE_CHECKING:
    from .session.information import InformationInput


async def brief_tools(ctx: TurnContext) -> str | None:
    if is_non_main_invocation():
        return None
    return (
        "Brief tracks the user's requirements (R), constraints (K), tool results (E) and Claims (C). "
        "It refreshes as you work. Use inspect_brief(refs) to look up an ID, file or question when useful.\n"
        "Call update_brief_requirements() when the task is missing or changes. Use update_brief() to "
        "refresh the summary after new work.\n"
        "Before committing, submitting or reporting completion, call review_brief(). It refreshes pending "
        "work and compares each requirement with the current code and Claims. Suggested links are hints.\n"
        "Read open_items for remaining gaps. Each why explains the gap and check suggests a next step. "
        "Address missing work and report any unresolved items by ID and reason. Review again only after "
        "relevant changes. On assessment_error, follow next_check. This review is advisory."
    )


def capture_user_input(
    information: InformationInput,
    text: str,
    origin: InvocationOrigin | None,
    context: TurnContext | None = None,
) -> None:
    origin = information.check_origin(origin, context)
    task_text = task_input(text)
    if task_text is not None:
        information.gate.capture_user_input(origin.invocation_id, task_text)
    information.record(
        "turn_context" if context is not None else "bound_user_input",
        origin,
        context=information.context_facts(context) if context is not None else None,
        prompt=text,
        model=information.model_identity,
    )


@cache
def _template_prefix(name: str = "brief.md") -> str:
    source = (Path(__file__).parent / "shortcuts" / name).read_text(encoding="utf-8")
    body = source.split("---", 2)[2].strip()
    return body.removesuffix("$ARGUMENTS")


@cache
def _shortcut_prefixes() -> tuple[str, ...]:
    """Recognize shipped prompts even when the user upgrades the plugin before the shortcut."""
    previous_lookup = _template_prefix("legacy.md")
    legacy = re.sub(r"(?m)^- `check <问题或文件路径>`.*\n", "", previous_lookup)
    previous = re.sub(r"(?m)^- `status`.*\n", "", legacy)
    return _template_prefix(), previous_lookup, legacy, legacy.replace(" 或 `check status`", ""), previous


@cache
def _shortcut_names() -> frozenset[str]:
    names = {"/brief"}
    manifest = Path(__file__).parents[3] / "icode.plugin.yaml"
    try:
        data = yaml.safe_load(manifest.read_text(encoding="utf-8"))
    except OSError, yaml.YAMLError:
        return frozenset(names)
    if isinstance(data, dict) and data.get("id") and isinstance(data.get("components"), dict):
        for key, component in data["components"].items():
            if str(key).startswith("shortcut/") and isinstance(component, dict) and component.get("alias") == "brief":
                names.add(f"/{data['id']}:{key}")
    return frozenset(names)


def _argument(text: str) -> str | None:
    """The TUI prepares context with the typed command and records the expanded template later."""
    text = text.strip()
    parts = text.split(maxsplit=1)
    if parts and parts[0] in _shortcut_names():
        return parts[1] if len(parts) > 1 else ""
    for prefix in _shortcut_prefixes():
        if text.startswith(prefix):
            return text[len(prefix) :].strip()
        if text == prefix.rstrip():
            return ""
    return None


def typed_shortcut(text: str) -> bool:
    parts = text.split(maxsplit=1)
    return bool(parts and parts[0] in _shortcut_names())


def original_input(text: str, typed: str | None) -> str | None:
    """Keep shell output out of tasks, but retain the body of other managed shortcuts."""
    if not typed:
        return text
    if shell_commands(typed):
        return None if typed_shortcut(typed) else typed
    if typed_shortcut(typed) and any(
        text.strip().startswith(prefix) or text.strip() == prefix.rstrip() for prefix in _shortcut_prefixes()
    ):
        # The editor may have replaced every argument since context preparation.
        return text
    if typed_shortcut(typed) and text.strip() != typed.strip():
        return None  # A modified or unrecognized template has no trusted argument boundary.
    if _argument(typed) is not None:
        return typed
    if _argument(text) is not None:
        # Another shortcut cannot dispatch a Brief operation through its expansion.
        return typed
    return text


def status_requested(text: str) -> bool:
    """Match a complete user command, never a mention or an arbitrary prompt ending in status."""
    return _argument(text) in {"status", "check status"}


def lookup_refs(text: str) -> list[str] | None:
    """Return lookup arguments, or None for status, explicit updates and ordinary chat."""
    argument = _argument(text)
    if argument is None or argument in {"status", "check status"}:
        return None
    if re.fullmatch(r"update(?:\s+(?:brief|goal(?:\s+.*)?))?", argument, re.DOTALL):
        return None
    query = re.sub(r"^check(?:\s+|$)", "", argument, count=1)
    if not query or query == "brief":
        return []
    parts = query.split()
    if all(re.fullmatch(r"[RK]\d+|[CE]-\d+", part) for part in parts):
        return parts
    return [query]


def task_input(text: str) -> str | None:
    """Only update goal can add task text through a shipped shortcut."""
    argument = _argument(text)
    if argument is None:
        return text
    change = re.fullmatch(r"update\s+goal\s+(.+)", argument, re.DOTALL)
    return change.group(1) if change else None
