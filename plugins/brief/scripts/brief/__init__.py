"""Compatibility exports for hosts that wire the manifest points explicitly.

Standard installations use the plugin root. Importing the implementation should
not construct a second extension or initialize optional host adapters.
"""

from __future__ import annotations

from pathlib import Path

__all__ = ["command_definitions", "dispatch", "extension", "prepare"]


def __getattr__(name: str):
    if name not in __all__:
        raise AttributeError(name)
    from .adapters.registry import load

    entry = load(Path(__file__).resolve().parents[2])
    globals().update(
        extension=entry.extension,
        prepare=entry.prepare,
        command_definitions=entry.command_definitions,
        dispatch=entry.dispatch,
    )
    return globals()[name]
