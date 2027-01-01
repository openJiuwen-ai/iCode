# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The profile-switch notice: what the new agent is told after a profile switch.

A switch stays pending until a request carrying its notice receives a response
or the first stream update. Earlier switches retain the original *from*.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence


@dataclass(frozen=True, slots=True)
class SwitchSnapshot:
    """A pending switch and the notice rendered for this build."""

    from_profile: str
    from_label: str
    to_label: str
    notice: str


class ProfileSwitchSource:
    """The profile switch one middleware announces, and the one a request last carried."""

    def __init__(self, tool_names: Sequence[str] | None) -> None:
        self._tool_names = _dedupe_tool_names(tool_names)
        self._pending_switch: SwitchSnapshot | None = None
        self._consumed_switch_to: str | None = None

    def set_profile_switch(self, from_profile: str, from_label: str, to_label: str) -> None:
        """Keep the origin even before the conversation has a switch history."""
        self._pending_switch = SwitchSnapshot(
            from_profile, from_label, to_label, self._format_profile_switch_hint(from_label, to_label)
        )

    def update_profile_switch_to(self, to_label: str) -> None:
        """Update *to* for consecutive switches (keep original *from*)."""
        if (pending := self._pending_switch) is not None:
            self.set_profile_switch(pending.from_profile, pending.from_label, to_label)

    @property
    def has_pending_switch(self) -> bool:
        return self._pending_switch is not None

    def snapshot_pending_switch(self) -> SwitchSnapshot | None:
        """Return the immutable pending switch, if any."""
        return self._pending_switch

    @property
    def consumed_switch_to(self) -> str | None:
        """The display name we switched to, if consumed this turn."""
        return self._consumed_switch_to

    def begin_turn(self) -> None:
        """Forget the switch the previous turn consumed."""
        self._consumed_switch_to = None

    def carried(self, switch: SwitchSnapshot) -> None:
        """Consume *switch* once the request carrying it receives a response.

        The pending switch clears only while it is still *switch*: one made
        during the request stays pending for the next turn.
        """
        self._consumed_switch_to = switch.to_label
        if self._pending_switch is switch:
            self._pending_switch = None

    def _format_profile_switch_hint(self, from_label: str, to_label: str) -> str:
        return f"[Agent profile switched from '{from_label}' to '{to_label}']\n{self._tool_guidance()}"

    def tool_update(self, previous: str) -> str | None:
        """Correct a retried turn's tool list without inventing a profile switch."""
        guidance = self._tool_guidance()
        if previous.endswith(guidance):
            return None
        return f"[Agent tools updated]\n{guidance}"

    def _tool_guidance(self) -> str:
        if self._tool_names:
            tools = ", ".join(self._tool_names)
            tool_hint = f"Your currently available tools are: {tools}."
        else:
            tool_hint = "Your current agent has no available tools."
        return (
            "System instructions may also have changed; read and follow your current instructions carefully. "
            "Earlier conversation may include tool-call records created by the previous agent. "
            f"{tool_hint} You may only use tools that are currently available to you; "
            "treat earlier tool calls as reference and context only."
        )


def _dedupe_tool_names(tool_names: Sequence[str] | None) -> tuple[str, ...]:
    """Return non-empty tool names in caller order, without duplicates."""
    if not tool_names:
        return ()
    names: list[str] = []
    seen: set[str] = set()
    for name in tool_names:
        clean = name.strip()
        if clean and clean not in seen:
            names.append(clean)
            seen.add(clean)
    return tuple(names)
