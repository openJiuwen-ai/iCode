"""Native keyed Brief updates and the optional, separate tool-result transport."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable, Sequence

from chrys.extensions import ContextState, ContextUpdate, ModelRequest, withdraw
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.foundation.text.tokenizer import (
    TOKEN_UNITS_PER_TOKEN,
    MixedLanguageTokenizer,
)
from chrys.foundation.trajectory.metadata import (
    ANALYTICS_ITEM_ID_KEY,
    TOOL_RESULT_ITEM_ID_METADATA_KEY,
)
from chrys.kernel import Message
from chrys.kernel.middleware import (
    ChatContext,
    ChatMiddleware,
    FunctionInvocationContext,
    FunctionMiddleware,
)
from chrys.service.agent_middleware.events.hook_dispatch import get_call_id

from ...implementation.gate.controller import BriefGate

logger = logging.getLogger(__name__)


BRIEF_KEY = "brief"
_TOKENIZER = MixedLanguageTokenizer()
_LIMIT = 4000


def context_text(brief: dict) -> str:
    """Keep a receipt distinct even when two published versions have identical excerpts."""
    body = brief["text"]
    reference = f"\n[Brief ref {brief['sequence']}]"
    if _TOKENIZER.count_tokens(body + reference) <= _LIMIT:
        return body + reference

    # Keep the gate's inspect instruction and check condition together. Prefer
    # unresolved items and evidence links to long excerpts from earlier claims.
    suffix = "\nBrief shortened. Use inspect_brief by R/K/C/E ID for details." + reference
    remaining = _LIMIT * TOKEN_UNITS_PER_TOKEN - _TOKENIZER.count_token_units(suffix)
    selected = {}
    lines = body.splitlines()
    # A Brief that shows no status marks no line: the gate names the requirements to keep instead.
    attention = frozenset(brief.get("attention_ids", ()))

    def priority(line: str) -> int:
        if line.startswith(("Previous support expired", "Evidence is incomplete", "Condition to verify:", "Goal:")):
            return 0
        if re.match(r"^\s*[!?]\s*[RK]\d+:", line) or "inspect_brief(" in line:
            return 1
        if (unmarked := re.match(r"^\s*([RK]\d+):", line)) and unmarked[1] in attention:
            return 1
        if re.search(r"\bE-\d+\b", line):
            return 2
        return 3

    for i in sorted(range(len(lines)), key=lambda index: priority(lines[index])):
        line = lines[i]
        if len(line) > 600:
            line = line[:420] + "…" + line[-179:]
        cost = _TOKENIZER.count_token_units(line + "\n")
        if cost <= remaining:
            selected[i] = line
            remaining -= cost
    return "\n".join(selected[i] for i in sorted(selected)) + suffix


async def before_model(event: ModelRequest) -> ContextUpdate | None:
    if event.context.invocation_type != "turn":
        return None
    from ..session.tool_session import tool_session

    runtime = tool_session(event.context)
    state = next((item for item in event.states if item.key == BRIEF_KEY), None)
    return await runtime.delivery.context_update(state)


class BriefToolDeliveryIdentity(FunctionMiddleware):
    """Correlate after_tool's event ID with the host's unique result item ID."""

    def __init__(self) -> None:
        self.calls: dict[str, str] = {}

    async def process(
        self,
        context: FunctionInvocationContext,
        call_next: Callable[[], Awaitable[None]],
    ) -> None:
        event_id = get_call_id(context)
        result_id = context.metadata.get(TOOL_RESULT_ITEM_ID_METADATA_KEY)
        if event_id and isinstance(result_id, str) and result_id:
            self.calls[event_id] = result_id
        await call_next()


class BriefDeliveryMiddleware(ChatMiddleware):
    """Only tool mode participates in the middleware chain."""

    def __init__(
        self,
        gate: BriefGate,
        origin: Callable[[], InvocationOrigin],
        *,
        mode: str = "injection",
    ) -> None:
        if mode not in ("injection", "tool"):
            raise ValueError("Unknown Brief delivery mode")
        self.mode = mode
        self.gate = gate
        self.origin = origin
        self._queued_sequence = None
        self._queued_invocation = None
        self.tool_identity = BriefToolDeliveryIdentity()

    async def context_update(self, state: ContextState | None) -> ContextUpdate | None:
        """An accepted placement is observable only on a subsequent model request."""
        if not self._active():
            return None
        # A receipt can arrive on the same turn that switches to tool delivery.
        # Check it before retiring the old target. Already delivered tool results
        # and legacy injections must never be offered again after a mode switch.
        pending = self.gate.pending_brief()
        # A versioned withdrawal is explicit. An absent receipt alone is not a reason to replay.
        withdrawn = state is not None and state.version > 0 and state.text is None
        if pending is None and state is None:
            return None
        brief = await self.gate.prepare_brief_for_request() if pending or withdrawn else self.gate.latest_brief()
        if not brief:
            return withdraw(BRIEF_KEY) if state and state.text is not None else None
        text = context_text(brief)
        if state is not None and state.text == text:
            if pending and state.confirmed and state.visible_version == state.version:
                self.gate.acknowledge_request(brief["sequence"])
            # iCode owns replay and deferral of an already staged target.
            return withdraw(BRIEF_KEY) if self.mode == "tool" else None
        if self.mode == "tool" or (not pending and not withdrawn):
            return withdraw(BRIEF_KEY) if state and state.text is not None else None
        return ContextUpdate(BRIEF_KEY, text)

    def _active(self) -> bool:
        origin = self.origin()
        if self.gate.closed or origin is None or origin.kind != "turn" or origin.session_id != self.gate.session_id:
            return False
        invocation = origin.invocation_id
        if invocation != self._queued_invocation:
            self._queued_sequence = None
            self._queued_invocation = invocation
        return True

    async def tool_result(self, original: str, *, result_id: str) -> str | None:
        """Append after evidence capture/maintenance; do not consume or acknowledge here."""
        if self.mode != "tool" or not self._active():
            return None
        # Optional delivery must not wait for model maintenance and cause the
        # host's 10-second after_tool deadline to withhold a successful result.
        if not self.gate.pending_brief() or self.gate.lock.locked():
            return None
        try:
            # Reprojection can yield and race with maintenance acquiring the lock.
            # Finish well before the host deadline; external cancellation propagates.
            async with asyncio.timeout(1):
                await self.gate.prepare_brief_for_request()
                async with self.gate.lock:
                    brief = self.gate.pending_brief()
                    if brief is None or self._queued_sequence == brief["sequence"]:
                        return None
                    self.gate.record_tool_delivery(brief["sequence"], result_id)
                    self._queued_sequence = brief["sequence"]
                    return original + "\n\n" + brief["text"]
        except TimeoutError:
            logger.info("Brief tool delivery deferred; original result retained and Brief remains pending")
            return None

    def _contains(self, messages: Sequence[Message], brief: dict) -> bool:
        """Match internal identity AND complete content; old same-text Briefs are not receipts."""
        for message in messages:
            for content in message.contents:
                if (
                    content.type == "function_result"
                    and content.additional_properties.get(ANALYTICS_ITEM_ID_KEY) in brief.get("tool_result_ids", ())
                    # Later host hooks can append context after the complete body.
                    and "\n\n" + brief["text"] in str(content.result)
                ):
                    return True
        return False

    async def process(self, context: ChatContext, call_next: Callable[[], Awaitable[None]]) -> None:
        if self.mode != "tool" or not self._active() or (context.options or {}).get("continuation_token") is not None:
            await call_next()
            return
        brief = await self.gate.prepare_brief_for_request() if self.gate.pending_brief() else None
        if brief:
            acknowledged = False

            def acknowledge(messages: Sequence[Message]) -> None:
                nonlocal acknowledged
                if not acknowledged and self._contains(messages, brief):
                    self.gate.acknowledge_request(brief["sequence"])
                    acknowledged = True
                    logger.info(
                        "Brief entered model request: session=%s sequence=%s revision=%s",
                        self.gate.session_id,
                        brief["sequence"],
                        brief["revision"],
                    )

            context.request_message_observers.append(acknowledge)
        try:
            await call_next()
        finally:
            if brief and self.gate.pending_brief():
                self._queued_sequence = None
