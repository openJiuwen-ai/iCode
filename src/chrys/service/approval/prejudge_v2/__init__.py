# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
"""Conservative AST and structured YAML pre-judge, independent of the legacy shell filter.

This module never executes or rewrites a command. Unsupported or incomplete
syntax cannot yield ALLOW. Only Tree-sitter is an optional runtime dependency.
"""

from __future__ import annotations

import hashlib
import logging
import re
from dataclasses import dataclass
from enum import StrEnum
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import yaml
from yaml.resolver import BaseResolver

from chrys.service.approval.safety_classifier import (
    BUSYBOX_SOURCE_CARRIER_APPLETS,
    PREJUDGE_SHELL_NAMES,
    busybox_applet_name,
    normalize_executable_name,
    prejudge_source_may_access_sensitive_data,
    shell_argv_may_access_sensitive_data,
)

from . import _bash_commands
from ._analysis import Analysis as Analysis
from ._analysis import CommandNode as CommandNode
from ._analysis import LiteralHeredoc, covered
from ._analysis import SourceCoverage as SourceCoverage

logger = logging.getLogger(__name__)


class _PolicyValidationError(ValueError):
    """Validation detail consisting only of fixed messages and rule positions."""


class _UniqueKeyLoader(yaml.SafeLoader):
    """Reject duplicate YAML keys instead of silently replacing a rule field."""


def _construct_unique_mapping(loader: _UniqueKeyLoader, node: yaml.MappingNode) -> dict[Any, Any]:
    result: dict[Any, Any] = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=True)
        if key in result:
            raise _PolicyValidationError("Duplicate YAML policy key")
        result[key] = loader.construct_object(value_node, deep=True)
    return result


_UniqueKeyLoader.add_constructor(
    BaseResolver.DEFAULT_MAPPING_TAG,
    _construct_unique_mapping,
)


class Route(StrEnum):
    ALLOW = "allow"
    DEFER = "defer"


_MATCH_DIAGNOSTIC_LIMIT = 32


@dataclass(frozen=True, slots=True)
class CommandMatch:
    source_span: tuple[int, int]
    rule_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class PreJudgeResult:
    route: Route
    reason_code: str
    matches: tuple[CommandMatch, ...]
    policy_id: str
    analysis_digest: str
    matches_truncated: bool = False
    executables: tuple[str, ...] = ()
    sensitive: bool = False
    decoded_sensitive_target: bool = False
    policy_candidate: Route = Route.DEFER
    unresolved_carrier: bool = False


MatcherField = Literal["argv_exact", "argv_first"]


@dataclass(frozen=True, slots=True)
class Matcher:
    """A single checked operation on complete static argv."""

    field: MatcherField
    tokens: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Rule:
    id: str
    match: Matcher


@dataclass(frozen=True, slots=True)
class Policy:
    mode: str
    policy_id: str
    rules: tuple[Rule, ...]


@lru_cache(maxsize=32)
def _warn_unsupported_dialect(dialect: str) -> None:
    logger.warning(
        "Structured Pre-Judge ALLOW rules are inactive for unsupported shell %r; "
        "AST rules cannot evaluate this dialect; ordinary approval, including the legacy readonly shortcut, applies",
        dialect,
    )


_BASH_DIALECTS = frozenset({"bash", "git_bash"})
_OPAQUE = PREJUDGE_SHELL_NAMES | frozenset(
    {
        ".",
        "[",
        "alias",
        "builtin",
        "cd",
        "chrt",
        "command",
        "coproc",
        "doas",
        "declare",
        "enable",
        "env",
        "eval",
        "exec",
        "export",
        "find",
        "getopts",
        "hash",
        "history",
        "ionice",
        "let",
        "mapfile",
        "nice",
        "nohup",
        "open",
        "osascript",
        "popd",
        "pushd",
        "read",
        "readarray",
        "readonly",
        "set",
        "setsid",
        "shopt",
        "source",
        "stdbuf",
        "su",
        "sudo",
        "test",
        "time",
        "timeout",
        "trap",
        "typeset",
        "unalias",
        "unset",
        "xargs",
    }
)
_CONTAINERS = frozenset(
    {
        "program",
        "list",
        "pipeline",
        "compound_statement",
        "subshell",
    }
)
_LAYOUT = b" \t\n"
_CONTROL = re.compile(rb"[^\x20-\x7e\t\n]")
_ESCAPED_LAYOUT = re.compile(rb"\\[ \t\n]")
_CONTAINER_PUNCTUATION = {
    "program": {b";"},
    "list": {b"&&", b"||"},
    "pipeline": {b"|"},
    "compound_statement": {b"{", b";", b"}"},
    "subshell": {b"(", b";", b")"},
}


def _digest(command: str, dialect: str) -> str:
    return hashlib.sha256((dialect + "\x00" + command).encode("utf-8", errors="surrogatepass")).hexdigest()


@lru_cache(maxsize=1)
def _language() -> Any:
    import tree_sitter_bash
    from tree_sitter import Language

    return Language(tree_sitter_bash.language())


def analyze(command: str, *, dialect: str = "bash") -> Analysis:
    if dialect not in _BASH_DIALECTS:
        return Analysis(SourceCoverage.UNPARSED, (), ("unsupported_dialect",))
    try:
        data = command.encode("utf-8")
    except UnicodeError:
        return Analysis(SourceCoverage.UNPARSED, (), ("parse_error",))
    if len(data) > 65536:
        return Analysis(SourceCoverage.UNPARSED, (), ("limit_exceeded",))
    if _CONTROL.search(data):
        return Analysis(SourceCoverage.UNPARSED, (), ("unsupported_input",))
    if _ESCAPED_LAYOUT.search(data):
        return Analysis(SourceCoverage.UNPARSED, (), ("line_continuation",))
    if b'$"' in data:
        return Analysis(SourceCoverage.UNPARSED, (), ("locale_translation",))
    try:
        from tree_sitter import Parser
    except ImportError as exc:
        raise RuntimeError("Enable the optional pre-judge dependencies first") from exc
    tree = Parser(_language()).parse(data)
    root = tree.root_node
    if root.has_error:
        return Analysis(SourceCoverage.UNPARSED, (), ("parse_error",))
    nodes: list[CommandNode] = []
    unsupported: list[str] = []
    literal_heredocs: dict[int, LiteralHeredoc] = {}
    nested_redirects: set[int] = set()
    command_suffixes: list[tuple[int, int]] = []
    arithmetic_shift_spans: list[tuple[int, int]] = []
    if (data[: root.start_byte] + data[root.end_byte :]).strip(_LAYOUT):
        unsupported.append("unaccounted_source")
    pending = [(root, 0)]
    count = 0
    while pending:
        node, depth = pending.pop()
        count += 1
        if count > 20000 or depth > 128:
            return Analysis(SourceCoverage.PARTIAL, tuple(nodes), ("limit_exceeded",))
        if node.type in {"ERROR", "MISSING"} or node.is_missing:
            # Recovered syntax is not reliable executable evidence.
            continue
        if node.type == "command":
            if node.has_error:
                unsupported.append("parse_error")
                continue
            parsed, suffix_end = _bash_commands.parse_command(node, data, literal_heredocs, nested_redirects)
            if suffix_end is not None and parsed.argv and parsed.source_span[1] < suffix_end:
                command_suffixes.append((parsed.source_span[1], suffix_end))
            nodes.append(parsed)
            continue
        if node.type not in _CONTAINERS:
            unsupported.append(node.type)
        elif not covered(node, data, _LAYOUT):
            unsupported.append("unaccounted_source")
        if node.type == "redirected_statement":
            for redirect in node.children_by_field_name("redirect"):
                if (
                    redirect.type != "heredoc_redirect"
                    or (literal := _bash_commands.literal_heredoc(redirect, data, command)) is None
                ):
                    continue
                literal_heredocs[redirect.id] = literal
        elif node.type == "binary_expression":
            operator = node.child_by_field_name("operator")
            if operator is not None and operator.type in {"<<", "<<="}:
                arithmetic_shift_spans.append((operator.start_byte, operator.end_byte))
        allowed = _CONTAINER_PUNCTUATION.get(node.type, ())
        # A do_group contains only the loop body. In reverse order, "then"
        # separates an if/elif body from its condition.
        operand_or_body = node.type in {"list", "pipeline", "if_statement", "elif_clause", "else_clause", "do_group"}
        for child in reversed(node.children):
            if child.type == "then":
                operand_or_body = False
            if child.is_named:
                if operand_or_body and child.type == "redirected_statement":
                    nested_redirects.add(child.id)
                pending.append((child, depth + 1))
            elif data[child.start_byte : child.end_byte] not in allowed:
                unsupported.append("unsupported_punctuation")
    nodes.sort(key=lambda item: item.source_span)
    if not nodes:
        unsupported.append("no_commands")
    if any(n.argv is None for n in nodes):
        unsupported.append("dynamic_word")
    coverage = SourceCoverage.PARTIAL if unsupported else SourceCoverage.COMPLETE
    if any(_opaque(n.argv or n.prefix) for n in nodes):
        unsupported.append("opaque_carrier")
    return Analysis(
        coverage,
        tuple(nodes),
        tuple(dict.fromkeys(unsupported)),
        literal_heredocs=tuple(literal_heredocs.values()),
        command_suffixes=tuple(command_suffixes),
        arithmetic_shift_spans=tuple(arithmetic_shift_spans),
    )


def _ensure_bash_parser() -> None:
    """Fail during configuration, not at the first shell invocation."""
    try:
        from tree_sitter import Parser

        Parser(_language())
    except Exception as exc:
        raise RuntimeError(
            "Enabled pre-judge requires tree-sitter==0.25.2 and tree-sitter-bash==0.25.1 with a compatible Bash grammar"
        ) from exc


def _compile_matcher(raw: object) -> Matcher:
    if not isinstance(raw, dict) or len(raw) != 1:
        raise _PolicyValidationError("Each match must have exactly one matcher field")
    field, tokens = next(iter(raw.items()))
    if field not in {"argv_exact", "argv_first"}:
        raise _PolicyValidationError("Unsupported matcher field")
    if (
        not isinstance(tokens, list)
        or not tokens
        or len(tokens) > 128
        or any(type(token) is not str or not token or len(token) > 4096 for token in tokens)
    ):
        raise _PolicyValidationError(f"Matcher {field} needs a non-empty list of literal string tokens")
    if field != "argv_exact" and len(tokens) != 1:
        raise _PolicyValidationError(f"Matcher {field} requires exactly one token")
    return Matcher(field, tuple(tokens))


def _compile_enabled_policy(content: dict[str, Any], mode: str) -> Policy:
    ident = content.get("policy_id")
    raw_rules = content.get("rules")
    if not isinstance(ident, str) or not ident or not isinstance(raw_rules, list) or len(raw_rules) > 1000:
        raise _PolicyValidationError("Invalid pre-judge policy_id or rules")
    _ensure_bash_parser()
    rules: list[Rule] = []
    seen: set[str] = set()
    for position, raw in enumerate(raw_rules, start=1):
        try:
            if not isinstance(raw, dict) or set(raw) != {"id", "effect", "target", "match"}:
                raise _PolicyValidationError("Invalid pre-judge rule fields; expected id, effect, target, match")
            rid, effect, target = (raw[key] for key in ("id", "effect", "target"))
            if not isinstance(rid, str) or not rid or rid in seen:
                raise _PolicyValidationError("Duplicate or invalid pre-judge rule ID")
            if effect != "allow" or target != "command":
                raise _PolicyValidationError("Pre-Judge rules require effect: allow and target: command")
            matcher = _compile_matcher(raw["match"])
        except _PolicyValidationError as exc:
            raise _PolicyValidationError(f"rule {position}: {exc}") from None
        seen.add(rid)
        rules.append(Rule(rid, matcher))
    return Policy(mode, ident, tuple(rules))


def _matches(matcher: Matcher, node: CommandNode) -> bool:
    """No expansions, expression interpreter or implicit prefix matching."""
    if node.argv is None:
        return False
    if matcher.field == "argv_first":
        return bool(node.argv) and node.argv[0] == matcher.tokens[0]
    return node.argv == matcher.tokens


def load_policy(path: Path, *, report_shadow_failure: bool = False) -> Policy:
    """Load the trusted policy; never require a parser to turn it off."""
    content: Any = None
    parser_failure = False
    try:
        try:
            source = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return Policy("off", "", ())
        # _UniqueKeyLoader derives from SafeLoader and rejects duplicate keys.
        content = yaml.load(source, Loader=_UniqueKeyLoader)  # noqa: S506
        # PyYAML's YAML 1.1 resolver turns unquoted 'off' into False.
        if content is None or content is False:
            return Policy("off", "", ())
        if not isinstance(content, dict) or set(content) - {"schema_version", "mode", "policy_id", "rules"}:
            raise _PolicyValidationError("Invalid pre-judge configuration")
        mode = content.get("mode")
        if mode is False or mode == "off":
            return Policy("off", "", ())
        if not isinstance(mode, str) or mode not in ("shadow", "enforce"):
            raise _PolicyValidationError("mode must be 'off', 'shadow', or 'enforce'")
        if type(content.get("schema_version")) is not int or content["schema_version"] != 1:
            raise _PolicyValidationError("Invalid pre-judge schema_version")
        return _compile_enabled_policy(content, mode)
    except _PolicyValidationError as exc:
        detail = str(exc)
    except yaml.YAMLError:
        detail = "Invalid YAML syntax"
    except OSError, UnicodeError:
        detail = "Could not read UTF-8 policy"
    except RuntimeError:
        parser_failure = True
        detail = "Parser unavailable; check tree-sitter==0.25.2 and tree-sitter-bash==0.25.1"
    except Exception:
        detail = "Could not validate policy"
    # Startup callers can log the exception. Keep parser and YAML internals out of its chain.
    message = f"Pre-Judge policy {path}: {detail}. Check the YAML and parser installation, then restart iCode."
    if not report_shadow_failure and isinstance(content, dict) and content.get("mode") == "shadow":
        logger.warning("%s Disabling shadow observation.", message)
        return Policy("off", "", ())
    if parser_failure:
        raise RuntimeError(message)
    raise ValueError(message)


def _opaque(argv: tuple[str, ...]) -> bool:
    if not argv:
        return False
    head = normalize_executable_name(argv[0])
    if head == "busybox":
        applet = busybox_applet_name(argv[1:])
        return applet is None or applet in BUSYBOX_SOURCE_CARRIER_APPLETS
    return head in _OPAQUE or (
        head == "printf"
        and (
            any(arg.startswith("-v") for arg in argv[1:2])
            or any(re.search(r"%[-+ #'0-9.*]*n", arg) for arg in argv[1:])
        )
    )


def route(command: str, dialect: str, policy: Policy) -> PreJudgeResult:
    digest = _digest(command, dialect)
    if policy.mode == "off":
        return PreJudgeResult(Route.DEFER, "off", (), policy.policy_id, digest)
    analysis = analyze(command, dialect=dialect)
    if dialect not in _BASH_DIALECTS:
        _warn_unsupported_dialect(dialect)
    matches: list[CommandMatch] = []
    remaining_hits = _MATCH_DIAGNOSTIC_LIMIT
    matches_truncated = False
    all_allowed = analysis.coverage_complete
    reason = analysis.unsupported[0] if analysis.unsupported else "unmatched_unit"
    raw = prejudge_source_may_access_sensitive_data(command, shell_name=dialect, analysis=analysis)
    raw_sensitive = raw is True
    argv_sensitive = False
    unresolved_carrier = raw is None
    for node in analysis.executable_nodes:
        node_rule_ids: list[str] = []
        allowed = False
        for rule in policy.rules:
            # ALLOW requires complete argv, never only a static prefix.
            if _matches(rule.match, node):
                allowed = True
                if remaining_hits == 0:
                    # Further matches on this node cannot change its coverage.
                    matches_truncated = True
                    break
                node_rule_ids.append(rule.id)
                remaining_hits -= 1
        if node_rule_ids:
            matches.append(CommandMatch(node.source_span, tuple(node_rule_ids)))
        all_allowed &= allowed
        classified = shell_argv_may_access_sensitive_data(
            node.argv or node.prefix,
            shell_name=dialect,
            complete=node.argv is not None,
            trailing_literals=node.trailing_literals,
        )
        argv_sensitive |= classified is True
        unresolved_carrier |= classified is None
        if node.argv and node.prefix != node.argv:
            # A trailing word must not resolve an uncertain carrier such as "bash 2>&- extra".
            before_redirect = shell_argv_may_access_sensitive_data(node.prefix, shell_name=dialect)
            argv_sensitive |= before_redirect is True
            unresolved_carrier |= before_redirect is None
    policy_candidate = Route.ALLOW if all_allowed else Route.DEFER
    sensitive = raw_sensitive or argv_sensitive
    if sensitive or unresolved_carrier:
        all_allowed = False
        reason = "sensitive_target" if sensitive else "unresolved_carrier"
    return PreJudgeResult(
        route=Route.ALLOW if all_allowed else Route.DEFER,
        reason_code="all_units_allowed" if all_allowed else reason,
        matches=tuple(matches),
        policy_id=policy.policy_id,
        analysis_digest=digest,
        matches_truncated=matches_truncated,
        executables=tuple(node.argv[0] for node in analysis.executable_nodes if node.argv) if all_allowed else (),
        sensitive=sensitive,
        decoded_sensitive_target=argv_sensitive and not raw_sensitive,
        policy_candidate=policy_candidate,
        unresolved_carrier=unresolved_carrier,
    )
