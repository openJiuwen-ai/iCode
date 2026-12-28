# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared YAML dump helper — readable output for human-edited profile files.

``yaml.dump``'s default behaviour wraps long / multi-line strings into
double-quoted scalars with ``\\n`` escapes.  Agent and model profile YAMLs
are meant to be opened and hand-edited by users, so we override string
serialisation to use the literal block style (``|``) whenever a string
contains a newline.  The result is natural, line-broken text with no
escape noise.

Scoped to a custom ``Dumper`` subclass so the representer does not leak
into other ``yaml.dump`` call sites in the process.
"""

from __future__ import annotations

from typing import Any

import yaml


class _BlockStyleDumper(yaml.SafeDumper):
    """SafeDumper variant that emits multi-line strings in block style."""


# YAML's reader treats NEL and the Unicode line/paragraph separators as line
# breaks in every scalar style, so a literal block would silently turn them
# into "\n" on the next load.  The per-line trim below would also swallow the
# remaining control characters (vertical tab, form feed, carriage return and
# U+001C-U+001E) whenever they sit at a line end, losing them the same way.
# Emit any string containing these double-quoted instead: that style escapes
# them as ``\v`` / ``\f`` / ``\r`` / ``\x1C`` / ``\N`` / ``\L`` / ``\P``
# and round-trips faithfully.
_BLOCK_STYLE_UNSAFE = "\x0b\x0c\r\x1c\x1d\x1e\x85\u2028\u2029"

# Only ASCII spaces and tabs are treated as padding.  Other whitespace such as
# NBSP or the ideographic space is content and must survive the trim.
_TRAILING_TRIM = " \t"


def normalized_yaml_string(data: str) -> str:
    """Return the value a reader will see after serialization."""
    if "\n" not in data or any(char in data for char in _BLOCK_STYLE_UNSAFE):
        return data
    # ``|`` preserves line breaks verbatim and is trivial for users to
    # edit.  Strip trailing spaces and tabs per line to avoid YAML's
    # "chomping"-style surprises where trailing whitespace changes meaning.
    # Split on "\n" alone: ``str.splitlines`` also breaks on vertical
    # tab, form feed, NEL and the Unicode separators, rewriting them into
    # real newlines before the emitter ever sees them.  The trailing empty
    # element keeps a final newline intact, so no extra append is needed.
    return "\n".join(line.rstrip(_TRAILING_TRIM) for line in data.split("\n"))


def _str_representer(dumper: yaml.SafeDumper, data: str) -> yaml.ScalarNode:
    """Use ``|`` for multi-line strings; leave single-line strings to the default."""
    if any(char in data for char in _BLOCK_STYLE_UNSAFE):
        return dumper.represent_scalar("tag:yaml.org,2002:str", data, style='"')
    if "\n" in data:
        cleaned = normalized_yaml_string(data)
        return dumper.represent_scalar("tag:yaml.org,2002:str", cleaned, style="|")
    return dumper.represent_scalar("tag:yaml.org,2002:str", data)


_BlockStyleDumper.add_representer(str, _str_representer)


def dump_yaml(data: Any) -> str:
    """Serialise *data* to YAML using human-friendly block-style strings.

    Args:
        data: Any ``yaml.dump``-compatible mapping / sequence / scalar.

    Returns:
        YAML text with ``default_flow_style=False``, keys in insertion
        order, unicode preserved, and multi-line strings rendered with
        ``|`` block scalars.
    """
    return yaml.dump(
        data,
        Dumper=_BlockStyleDumper,
        default_flow_style=False,
        allow_unicode=True,
        sort_keys=False,
    )
