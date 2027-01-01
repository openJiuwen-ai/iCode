# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure policy tables: runtime config, owner identity and lifetime, per-tool rules, app & input safety guards.

Every decision about *who* owns the desktop helper, *how long* it may sit idle, *which* apps/hotkeys
are blocked, and *whether* system-level HID input is allowed lives here; the adapter gate and registry
only execute these decisions (zero chrys / helper imports).
"""

from __future__ import annotations

import logging
import math
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from .protocol import ComputerError, NormalizedStep

logger = logging.getLogger(__name__)

OwnerKey = tuple[str | None, str, str] | tuple[str | None, str, str, str, str]
Scope = Literal["session", "invocation"]

_ENV_PREFIX = "ICODE_CUA_"

DEFAULT_BLOCKED_APPS: frozenset[str] = frozenset(
    {
        "1password",
        "bitwarden",
        "keepass",
        "keepassxc",
        "lastpass",
        "dashlane",
        "keychain access",
        "credentialuibroker",
        "consent",
        "taskmgr",
        "regedit",
        "secpol",
        "gpedit",
        "secedit",
        "sudo",
        "polkit-gnome-authentication-agent-1",
        "cmd",
        "powershell",
        "pwsh",
        "wscript",
        "cscript",
        "mshta",
        "bash",
        "sh",
        "windowsterminal",
        "wt",
        "conhost",
        "wezterm-gui",
        "alacritty",
        "kitty",
        "warp",
        "mintty",
        "hyper",
        "tabby",
        "rio",
        "ghostty",
    }
)

_SENSITIVE_ENV_RE = re.compile(
    r"(?:KEY|PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER)",
    re.IGNORECASE,
)


def scrub_child_env(source: Mapping[str, str] | None = None, *, keep_cua: bool = True) -> dict[str, str]:
    """Return a copy of *source* (default ``os.environ``) stripped of host secrets and ``CHRYS_*`` internals.

    Prevents LLM API keys, tokens, and host config variables from leaking into the native helper
    or third-party desktop applications launched via ``computer_app(action='open')``.
    """
    env = os.environ if source is None else source
    out: dict[str, str] = {}
    for key, value in env.items():
        upper = key.upper()
        if upper.startswith("CHRYS_"):
            continue
        if not keep_cua and upper.startswith(_ENV_PREFIX):
            continue
        if _SENSITIVE_ENV_RE.search(key):
            continue
        out[key] = value
    return out


# Canonicalized lowercase modifier+key combinations always refused for safety.
# Windows/macOS/Linux OS-key aliases (win/super/meta/cmd/command) all canonicalize to ``meta``.
DEFAULT_BLOCKED_HOTKEYS: frozenset[str] = frozenset(
    {
        "ctrl+alt+delete",
        "ctrl+shift+escape",
        "meta+l",
        "meta+r",
        "ctrl+meta+q",
        "alt+meta+escape",
        "alt+f4",
    }
)

_MODIFIER_ALIASES: Mapping[str, str] = {
    "control": "ctrl",
    "ctl": "ctrl",
    "option": "alt",
    "opt": "alt",
    "command": "meta",
    "cmd": "meta",
    "windows": "meta",
    "win": "meta",
    "super": "meta",
    "meta": "meta",
    "return": "enter",
    "enter": "enter",
    "bs": "backspace",
    "backspace": "backspace",
    "delete": "delete",
    "del": "delete",
    "escape": "escape",
    "esc": "escape",
    "pgup": "pageup",
    "pageup": "pageup",
    "pgdn": "pagedown",
    "pagedown": "pagedown",
    "arrowleft": "left",
    "left": "left",
    "arrowright": "right",
    "right": "right",
    "arrowup": "up",
    "up": "up",
    "arrowdown": "down",
    "down": "down",
}
_MODIFIER_ORDER = ("ctrl", "alt", "shift", "meta")


def parse_hotkey_tokens(raw: str) -> tuple[frozenset[str], frozenset[str]]:
    """Split a hotkey string into canonical ``(modifiers, non_modifier_keys)`` sets."""
    parts = [_MODIFIER_ALIASES.get(tok.strip().lower(), tok.strip().lower()) for tok in raw.split("+") if tok.strip()]
    mods = frozenset(p for p in parts if p in _MODIFIER_ORDER)
    keys = frozenset(p for p in parts if p not in _MODIFIER_ORDER)
    return mods, keys


def canonicalize_hotkey(raw: str) -> str:
    """Canonicalize modifier aliases & order so ``Alt+Ctrl+Del`` -> ``ctrl+alt+delete`` and ``Cmd+L`` -> ``meta+l``."""
    parts = [_MODIFIER_ALIASES.get(tok.strip().lower(), tok.strip().lower()) for tok in raw.split("+") if tok.strip()]
    if not parts:
        return ""
    mods = [m for m in _MODIFIER_ORDER if m in parts]
    keys = [p for p in parts if p not in _MODIFIER_ORDER]
    return "+".join([*mods, *keys])


def is_hotkey_blocked(raw: str, blocked_hotkeys: frozenset[str]) -> bool:
    """Return True if *raw* equals OR is a superset of any blocked hotkey (e.g. ``alt+shift+f4``, ``alt+f4+x``)."""
    mods, keys = parse_hotkey_tokens(raw)
    if not mods and not keys:
        return False
    for rule in blocked_hotkeys:
        b_mods, b_keys = parse_hotkey_tokens(rule)
        if (b_mods or b_keys) and b_mods <= mods and b_keys <= keys:
            return True
    return False


def _split_csv(raw: str) -> frozenset[str]:
    return frozenset(item.strip().lower() for item in raw.split(",") if item.strip())


@dataclass(frozen=True, slots=True)
class ComputerConfig:
    """Process-wide knobs snapshotted once from ``ICODE_CUA_*``; <= 0 disables that timeout/limit."""

    session_idle_seconds: float = 1800.0
    invocation_idle_seconds: float = 90.0
    start_timeout: float = 20.0
    op_timeout: float = 120.0
    close_timeout: float = 8.0
    screenshot_keep: int = 50
    helper_path: str = ""
    block_system_input: bool = False
    semantic_continuation: bool = False
    incremental: bool = False
    local_refresh: bool = False
    guarded_actions: frozenset[str] = frozenset()
    required_checks: frozenset[str] = frozenset()
    allow_elevated: bool = False
    allow_agent_host: bool = False
    allowed_apps: frozenset[str] = frozenset()
    blocked_apps: frozenset[str] = DEFAULT_BLOCKED_APPS
    blocked_hotkeys: frozenset[str] = DEFAULT_BLOCKED_HOTKEYS
    lease_dir: str = ""

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> ComputerConfig:
        source = os.environ if env is None else env
        defaults = cls()

        def number(name: str, default: float) -> float:
            raw = source.get(_ENV_PREFIX + name, "").strip()
            if not raw:
                return default
            try:
                value = float(raw)
            except ValueError:
                return default
            return value if math.isfinite(value) else default

        def flag(name: str, default: bool, *, fail_closed: bool) -> bool:
            raw = source.get(_ENV_PREFIX + name, "").strip().lower()
            if not raw:
                return default
            if raw in {"1", "true", "yes", "on"}:
                return True
            if raw in {"0", "false", "no", "off"}:
                return False
            logger.error(
                "Unrecognized boolean value %r for %s%s; failing closed to %s",
                raw,
                _ENV_PREFIX,
                name,
                fail_closed,
            )
            return fail_closed

        extra_blocked = frozenset(
            t for raw in _split_csv(source.get(_ENV_PREFIX + "BLOCKED_APPS", "")) if (t := normalize_app_token(raw))
        )
        allowed_apps = frozenset(
            t for raw in _split_csv(source.get(_ENV_PREFIX + "ALLOWED_APPS", "")) if (t := normalize_app_token(raw))
        )
        extra_hotkeys = frozenset(
            c for raw in _split_csv(source.get(_ENV_PREFIX + "BLOCKED_HOTKEYS", "")) if (c := canonicalize_hotkey(raw))
        )
        blocked_apps = (defaults.blocked_apps | extra_blocked) - allowed_apps
        if allowed_apps:
            shadowed = sorted(app for app in allowed_apps if any(_matches_app_rule(app, rule) for rule in blocked_apps))
            if shadowed:
                logger.warning(
                    "ICODE_CUA_ALLOWED_APPS entries %s remain blocked by prefix rules in ICODE_CUA_BLOCKED_APPS "
                    "(exact allowlist overrides only identical blocked tokens; safety prefix blocks take precedence).",
                    ", ".join(shadowed),
                )
        return cls(
            session_idle_seconds=number("SESSION_IDLE_SECONDS", defaults.session_idle_seconds),
            invocation_idle_seconds=number("INVOCATION_IDLE_SECONDS", defaults.invocation_idle_seconds),
            start_timeout=number("START_TIMEOUT", defaults.start_timeout),
            op_timeout=number("OP_TIMEOUT", defaults.op_timeout),
            close_timeout=number("CLOSE_TIMEOUT", defaults.close_timeout),
            screenshot_keep=max(0, int(number("SCREENSHOT_KEEP", defaults.screenshot_keep))),
            helper_path=source.get(_ENV_PREFIX + "HELPER", "").strip(),
            required_checks=_split_csv(source.get(_ENV_PREFIX + "REQUIRED_CHECKS", "")),
            guarded_actions=_split_csv(source.get(_ENV_PREFIX + "GUARDED_ACTIONS", "")),
            local_refresh=flag("LOCAL_REFRESH", False, fail_closed=False),
            incremental=flag("INCREMENTAL", False, fail_closed=False),
            semantic_continuation=flag("SEMANTIC_CONTINUATION", False, fail_closed=False),
            block_system_input=flag("BLOCK_SYSTEM_INPUT", defaults.block_system_input, fail_closed=True),
            allow_elevated=flag("ALLOW_ELEVATED", defaults.allow_elevated, fail_closed=False),
            allow_agent_host=flag("ALLOW_AGENT_HOST", defaults.allow_agent_host, fail_closed=False),
            allowed_apps=allowed_apps,
            blocked_apps=blocked_apps,
            blocked_hotkeys=defaults.blocked_hotkeys | extra_hotkeys,
            lease_dir=source.get(_ENV_PREFIX + "LEASE_DIR", "").strip(),
        )


@dataclass(frozen=True, slots=True)
class Owner:
    """Who holds the desktop helper: identity key, lifetime scope, and idle reclaim delay."""

    key: OwnerKey
    scope: Scope
    idle_seconds: float
    helper_path: str = ""


def resolve_owner(
    session_id: str | None,
    invocation_type: str | None,
    invocation_id: str | None,
    config: ComputerConfig,
    *,
    binding_id: str | None = None,
    helper_path: str = "",
) -> Owner:
    """Map a host invocation to its desktop owner.

    Main chat owns one session-scoped helper across turns; sub-agent calls and workflow nodes own
    invocation-scoped access (subject to the single-desktop lease); side questions and unknown
    invocation kinds cannot use desktop automation.
    """

    # The host caches a module across consumers. Keep their live state separate
    # while sharing the process-wide quota and cleanup machinery.
    def key(scope: str, call: str) -> OwnerKey:
        if binding_id is None:
            return session_id, scope, call
        return session_id, scope, call, binding_id, helper_path

    match invocation_type or "turn":
        case "turn":
            return Owner(key("session", ""), "session", config.session_idle_seconds, helper_path)
        case "sub_agent" | "workflow_node" as kind if invocation_id:
            return Owner(key(kind, invocation_id), "invocation", config.invocation_idle_seconds, helper_path)
        case kind:
            raise ComputerError("unavailable", f"Computer tools are not available in a {kind} invocation.")


@dataclass(frozen=True, slots=True)
class ToolSpec:
    """One tool's fixed rules: approval, result token budget, and whether it may lazy-start the helper."""

    requires_approval: bool
    max_tokens: int
    lazy_start: bool = True


TOOL_SPECS: Mapping[str, ToolSpec] = {
    "computer_list_apps": ToolSpec(requires_approval=False, max_tokens=2000, lazy_start=True),
    "computer_observe": ToolSpec(requires_approval=False, max_tokens=4000, lazy_start=True),
    "computer_act": ToolSpec(requires_approval=True, max_tokens=4000, lazy_start=True),
    "computer_app": ToolSpec(requires_approval=True, max_tokens=3000, lazy_start=True),
    "computer_clipboard": ToolSpec(requires_approval=True, max_tokens=2000, lazy_start=True),
    "computer_wait": ToolSpec(requires_approval=False, max_tokens=3000, lazy_start=True),
    "computer_close": ToolSpec(requires_approval=False, max_tokens=1000, lazy_start=False),
}


def normalize_app_token(raw: str) -> str:
    """Normalize an app id, executable name, or full filesystem path to its lowercase executable stem."""
    cleaned = raw.strip().strip('"').strip("'").replace("\\", "/")
    base = cleaned.rsplit("/", 1)[-1].strip().lower()
    for suffix in (".exe", ".com", ".bat", ".cmd", ".app"):
        if base.endswith(suffix):
            base = base.removesuffix(suffix)
            break
    return base


def _matches_app_rule(token: str, rule: str) -> bool:
    """Exact stem match, or word-delimited prefix match (e.g. ``1password-cli`` matches ``1password``)."""
    return token == rule or token.startswith((f"{rule}-", f"{rule}_", f"{rule} "))


def check_app_allowed(app_name_or_id: str, config: ComputerConfig) -> None:
    """Reject blocked security/credential/shell apps and enforce exact allowlist when configured."""
    token = normalize_app_token(app_name_or_id)
    if not token:
        return
    if any(_matches_app_rule(token, blocked) for blocked in config.blocked_apps):
        raise ComputerError(
            "blocked",
            f"Application {app_name_or_id!r} is blocked by desktop safety policy (credential/security/shell app).",
        )
    if config.allowed_apps and token not in config.allowed_apps:
        raise ComputerError(
            "blocked",
            f"Application {app_name_or_id!r} is not in ICODE_CUA_ALLOWED_APPS.",
        )


def check_steps_policy(steps: Sequence[NormalizedStep], config: ComputerConfig) -> None:
    """Enforce hotkey denylist, app policy, and honest ``block_system_input`` routing on every step.

    Unlike DSH's Windows scroll bug, ``scroll`` is NEVER exempted from ``block_system_input``.
    When ``block_system_input=True``, only non-HID steps (``wait``, ``focus``, and ``ref``-targeted
    UIA/AX semantic actions) are permitted; raw coordinate or global HID input is refused.
    """
    for idx, step in enumerate(steps, 1):
        if step.app_id:
            check_app_allowed(step.app_id, config)
        if step.op in {"key", "press", "hotkey"} and is_hotkey_blocked(step.key, config.blocked_hotkeys):
            raise ComputerError(
                "blocked",
                f"step[{idx}] ({step.op} {step.key!r}) matches or contains a blocked hotkey combination.",
            )
        if config.block_system_input or config.guarded_actions:
            # Honest routing: scroll, move, drag, raw coordinate clicks, and global keyboard HID are all system input.
            if step.op in {"move", "drag", "scroll", "key", "press", "hotkey"}:
                raise ComputerError(
                    "blocked",
                    f"step[{idx}] ({step.op}) requires system-level HID input, which is disabled by ICODE_CUA_BLOCK_SYSTEM_INPUT.",
                )
            if step.op in {"click", "double_click", "right_click", "type"} and not step.ref:
                raise ComputerError(
                    "blocked",
                    f"step[{idx}] ({step.op}) without a UI ref requires system-level HID input, which is disabled.",
                )
