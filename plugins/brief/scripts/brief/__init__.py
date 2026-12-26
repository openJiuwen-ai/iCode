"""Brief bundle entry; package-local imports, no sys.path or global aliases.

The manifest-driven entry. The released iCode does not load it directly: its
extension loader imports the plugin root ``__init__.py``, which takes this
module's tools and registers the other points itself.

First layer: the plugin root holds icode.plugin.yaml and one folder per extension
point (tools/brief.yaml, hooks/brief.yaml, …). adapters.registry reads them and registers every
point from adapters/ (the second layer), which converts host objects and calls
implementation/. ``extension`` uses the existing extension author API;
``prepare``, ``command_definitions`` and ``dispatch`` are our explicit integration
seams, not auto-discovered iCode plugin APIs.
"""

from pathlib import Path

from .adapters.registry import load

_entry = load(Path(__file__).resolve().parents[2])
extension = _entry.extension
prepare = _entry.prepare
command_definitions = _entry.command_definitions
dispatch = _entry.dispatch

__all__ = ["command_definitions", "dispatch", "extension", "prepare"]
