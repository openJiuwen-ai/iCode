# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Keep the same handoff across live switches, rebuilds and session restores."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from chrys.service.profiles.agents.registry import AgentProfileRegistry
    from chrys.service.profiles.agents.schema import AgentProfile


def profile_changed(name: str, profile_id: str, target: AgentProfile) -> bool:
    """A rename also needs to refresh the destination of a pending switch."""
    return name != target.name or bool(profile_id and target.id and profile_id != target.id)


def _matches_profile_id(
    name: str, profile_id: str, target: AgentProfile, registry: AgentProfileRegistry | None
) -> bool:
    if not profile_id or profile_id != target.id:
        return False
    if name == target.name or registry is None:
        return True
    # A copied profile may share an ID with the original. Use the same
    # exact-name tie-breaker as restore, while allowing an actual rename.
    original = registry.get_by_id(profile_id, disambiguating_name=name)
    return original is not None and original.name == target.name


def _returned_to_origin(
    name: str, profile_id: str, label: str, target: AgentProfile, registry: AgentProfileRegistry | None
) -> bool:
    if not profile_id or not target.id:
        # Older switches stored just the name and display label. Never
        # collapse a replacement into the previous author's history.
        if label and label != (target.display_name or target.name):
            return False
        if name == target.name:
            return True
        if not label or registry is None or registry.get(name) is not None:
            return False
        renamed = registry.resolve_selector(label)
        return renamed is not None and renamed.name == target.name
    return _matches_profile_id(name, profile_id, target, registry)


def pending_origin(
    state: dict[str, Any], saved_profile: str, saved_id: str = "", *, notice_dropped: bool = False
) -> tuple[str, str] | None:
    """Recover the latest handoff if still pending or its only carrier was retired."""
    switches = state.get("agent_profile_switches")
    if not switches or not isinstance(last := switches[-1], dict):
        return None
    if saved_id and last.get("to_id"):
        if saved_id != last["to_id"]:
            return None
    elif last.get("to") != saved_profile:
        return None
    # Older saves recorded only the message boundary. A switch at the very
    # end of history had no subsequent request to carry its notice.
    pending = notice_dropped or last.get("pending", last.get("at_message_index") == len(state.get("messages", [])))
    origin = last.get("from")
    if pending is not True or not isinstance(origin, str) or not origin:
        return None
    return origin, last.get("from_display") or origin


def record_profile_switch(
    state: dict[str, Any],
    *,
    previous: str,
    previous_label: str,
    previous_id: str,
    registry: AgentProfileRegistry | None,
    target: AgentProfile,
    pending: tuple[str, str] | None,
) -> tuple[str, str] | None:
    """Merge consecutive changes until a request carries the handoff."""
    origin, label = pending or (previous, previous_label or previous)
    switches = state.setdefault("agent_profile_switches", [])
    entry: dict[str, Any]
    if pending and switches:
        # Preserve the original boundary even if an interrupted attempt
        # added messages before the next switch.
        entry = switches.pop()
    else:
        entry = {
            "from": origin,
            "from_id": previous_id,
            "from_display": label,
            "at_message_index": len(state.get("messages", [])),
        }
    # Legacy switches lack IDs, but session metadata identifies their destination.
    # If it was renamed, its now-unique label cannot prove a return to the origin.
    same_destination = (
        pending is not None
        and not entry.get("from_id")
        and _matches_profile_id(previous, previous_id, target, registry)
    )
    if not same_destination and _returned_to_origin(
        origin, entry.get("from_id", ""), entry.get("from_display", ""), target, registry
    ):
        return None
    entry.update(
        to=target.name,
        to_id=target.id,
        to_display=target.display_name or target.name,
        timestamp=datetime.now(UTC).isoformat(),
    )
    switches.append(entry)
    return origin, label
