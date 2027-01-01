"""Brief-owned native configuration; no host settings schema changes."""

import json
from pathlib import Path

from chrys.foundation.platform import conventional_config_dir

DEFAULT_BRIEF_BUDGET_CHARS = 15000
DEFAULT_TURN_CALLS = 40
DEFAULT_TURN_TOKENS = 655_360


def load_brief_budget(config_directory: Path | None = None) -> int | None:
    return load_brief_options(config_directory)["brief_budget_chars"]


def load_brief_options(config_directory: Path | None = None) -> dict[str, bool | int | str | None]:
    defaults = {
        "brief_budget_chars": DEFAULT_BRIEF_BUDGET_CHARS,
        "delivery_mode": "injection",
        "turn_budget_calls": DEFAULT_TURN_CALLS,
        "turn_budget_tokens": DEFAULT_TURN_TOKENS,
        "requirement_excerpt_chars": 80,
        "claim_excerpt_chars": 160,
        "auto_update_requirement_status": False,
    }
    path = (config_directory or conventional_config_dir()).resolve() / "brief.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return defaults
    except (ValueError, OSError) as exc:
        raise ValueError(f"Cannot read Brief configuration: {path}") from exc
    if not isinstance(raw, dict) or set(raw) - defaults.keys():
        raise ValueError(f"{path}: expected an object containing only {', '.join(defaults)}")
    value = raw.get("brief_budget_chars", DEFAULT_BRIEF_BUDGET_CHARS)
    if value is not None and (type(value) is not int or value < 1000):
        raise ValueError(f"{path}: brief_budget_chars must be an integer >= 1000, or null for unlimited")
    for key, minimum in (("turn_budget_calls", 5), ("turn_budget_tokens", 65_536)):
        if key in raw and (type(raw[key]) is not int or raw[key] < minimum):
            raise ValueError(f"{path}: {key} must be an integer >= {minimum}")
    for key in ("requirement_excerpt_chars", "claim_excerpt_chars"):
        if key in raw and (type(raw[key]) is not int or raw[key] < 16):
            raise ValueError(f"{path}: {key} must be an integer >= 16")
    if type(raw.get("auto_update_requirement_status", False)) is not bool:
        raise ValueError(f"{path}: auto_update_requirement_status must be true or false")
    if raw.get("delivery_mode", "injection") not in ("injection", "tool"):
        raise ValueError(f"{path}: delivery_mode must be injection or tool")
    return defaults | raw
