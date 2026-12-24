"""Capture replies and readable reasoning as statements, without changing the main response."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from typing import TYPE_CHECKING

from chrys.extensions import ModelReply
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.kernel import ContextProvider
from chrys.kernel.middleware import ChatMiddleware
from chrys.orchestration.invoker.origin import current_invocation_origin
from chrys.service.extension_runtime import current_extension_scope

if TYPE_CHECKING:
    from ..session.information import InformationInput

logger = logging.getLogger(__name__)


async def after_model(event: ModelReply) -> None:
    """Only host-finalized, readable output contributes statements. Never infer evidence."""
    if event.context.invocation_type != "turn":
        return
    from ..session.tool_session import tool_session

    runtime = tool_session(event.context)
    information = runtime.information
    origin = information.check_origin(current_invocation_origin.get(), event.context)
    thought = next((part.strip() for part in (*event.reasoning, *event.summaries) if part.strip()), "")
    text = f"{event.text}\n[reasoning]\n{thought}".strip() if thought else event.text
    if not text.strip():
        return
    async with information.gate.lock:
        session = await information.gate.ready()
        if session.record_assistant_reply(
            message_id=f"icode:{event.event_id}", text=text, order=len(session.statements.seen)
        ):
            information.gate.save()
            information.record(
                "assistant_reply",
                origin,
                message_id=event.event_id,
                text=text,
                provider_call_ids=[call.call_id for call in event.calls],
            )


class ConfirmedMaintenance(ChatMiddleware):
    """Drain a confirmed batch outside the host's short, shared observation budget."""

    def __init__(self, information: InformationInput) -> None:
        self.information = information

    async def process(self, context, call_next) -> None:
        origin = current_invocation_origin.get()
        info = self.information
        if (
            origin is not None
            and origin.kind == "turn"
            and origin.session_id == info.gate.session_id
            and origin.invocation_id == info.maintenance_invocation
            and not info.gate.closed
            and (context.options or {}).get("continuation_token") is None
        ):
            info.maintenance_invocation = None
            await maintain_confirmed(info, origin)
        await call_next()


async def maintain_confirmed(information: InformationInput, origin: InvocationOrigin) -> None:
    # A tool or observer model expires when that callback returns. Obtain a fresh
    # binding under the same host budget for this request, including on retry.
    scope = current_extension_scope.get()
    model = None
    try:
        if scope is not None and scope.models is not None:
            model = scope.models.bind(origin.invocation_id, information.extension_id, "turn.brief_maintenance")
        with information.gate.model.bind(model):
            async with asyncio.timeout(240):
                outcome = await information.gate.automatic_brief()
        if outcome is not None:
            logger.info(
                "Brief automatic Brief maintained: reason=%s revision=%s processed=%s latest=%s",
                outcome["reason"],
                outcome["revision"],
                outcome["processed_evidence_seq"],
                outcome["latest_evidence_seq"],
            )
    except Exception as exc:  # noqa: BLE001 - Preserve the host request when optional maintenance fails.
        logger.warning("Brief automatic maintenance failed (%s); evidence remains pending", type(exc).__name__)
    finally:
        if model is not None:
            model.release()


class BriefTurnProvider(ContextProvider):
    """Keep turn-scoped instructions, optional tool transport and final maintenance."""

    def __init__(
        self,
        information: InformationInput,
        origin: Callable[[], InvocationOrigin],
        *,
        delivery=None,
    ) -> None:
        ContextProvider.__init__(self, "brief-llm-response-capture")
        self.information = information
        self.origin = origin
        from .delivery import BriefDeliveryMiddleware

        self.delivery = delivery or BriefDeliveryMiddleware(information.gate, origin)
        self.delivery.origin = origin

    async def before_run(self, *, agent, session, context, state) -> None:
        from ..prompts import BRIEF_READING_GUIDE

        context.extend_middleware("brief-confirmed-maintenance", ConfirmedMaintenance(self.information))
        context.extend_instructions(self.source_id, BRIEF_READING_GUIDE)
        if self.delivery.mode == "tool":
            self.delivery.tool_identity.calls.clear()
            context.extend_middleware("brief-tool-delivery-identity", self.delivery.tool_identity)
            context.extend_middleware("brief-delivery", self.delivery)

    async def after_run(self, *, agent, session, context, state) -> None:
        self.information.maintenance_invocation = None
        self.information.comparison.flush()
        # The already registered ContextProvider receives completed turns. Never
        # run the main agent again or represent this persisted snapshot as delivery.
        try:
            self.information.check_origin(self.origin())
            async with asyncio.timeout(240):
                outcome = await self.information.gate.finish_turn()
                if outcome and outcome["maintenance_error"] == "partial_delta":
                    logger.warning("Brief turn-end maintenance rejected some Claim updates")
                elif outcome and outcome["maintenance_error"]:
                    logger.warning("Brief turn-end maintenance did not commit; pending evidence retained")
        except Exception as exc:
            logger.warning("Brief turn-end maintenance failed (%s)", type(exc).__name__)
