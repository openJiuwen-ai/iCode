# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Translate accepted work into detached SDK values. No messages or provider state cross this boundary."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal

from chrys.extensions import (
    ContextView,
    HistoryChange,
    HookNotice,
    ModelReply,
    ModelRequest,
    ObservedCall,
    ObservedResult,
    UserInput,
)
from chrys.foundation.hosted_tools import normalize_hosted_tool_status
from chrys.foundation.models.history_markers import ANSWER_SEGMENT_KEY, HistoryMarkerKind
from chrys.foundation.models.invocations import current_invocation_origin
from chrys.foundation.models.turns import is_human_user_message
from chrys.foundation.tool_execution_stamp import encode_json_like
from chrys.foundation.tool_result_metadata import (
    TOOL_INTERRUPTED_METADATA_KEY,
    TOOL_RESULT_FACTS_KEY,
    TOOL_RESULT_METADATA_KEY,
    process_exit_code_from_metadata,
    read_tool_result_fact,
    shell_exit_code_from_metadata,
    tool_result_metadata_failure_state,
    tool_result_metadata_is_rejected,
)
from chrys.foundation.trajectory.ids import is_valid_analytics_id, new_analytics_id
from chrys.foundation.trajectory.metadata import read_analytics_item_id, read_operation_id
from chrys.kernel.observation import deliver_accepted
from chrys.service import extension_state
from chrys.service.extension_callbacks import extension_callback
from chrys.service.extension_model import model_context
from chrys.service.llm.reasoning_display import readable_reasoning
from chrys.service.vision import IMAGE_STUB_KEY

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from chrys.extensions import ContextState, Observation, ObserverDeclaration, RequestMessage
    from chrys.kernel import ChatResponse, Content, Message
    from chrys.service.agent_middleware.events.hosted_tools import HostedToolView
    from chrys.service.extension_runtime import BoundRuntime

logger = logging.getLogger(__name__)
_STEP_SECONDS = 5.0
_FAILED = object()


def _json(value: object) -> str | None:
    try:
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    except TypeError, ValueError, RecursionError:
        return None


def _proposal(item: Content, *, discarded: bool = False, fallback_id: str | None = None) -> ObservedCall:
    args = item.arguments
    return ObservedCall(
        execution_id=read_operation_id(item.additional_properties)
        or (new_analytics_id() if fallback_id is None else fallback_id),
        call_id=item.call_id or "",
        name=item.name or item.tool_name or "",
        arguments=args if isinstance(args, str) else _json(args) if args is not None else None,
        hosted=item.provider_hosted or item.type != "function_call",
        discarded=discarded,
    )


def _text(result: Content | None) -> str:
    if result is None:
        return ""
    # Non-vision requests contain receiver-only placeholders, absent from the committed tool text.
    if result.items and any(item.additional_properties.get(IMAGE_STUB_KEY) for item in result.items):
        return "\n".join(
            item.text
            for item in result.items
            if item.type == "text" and item.text and not item.additional_properties.get(IMAGE_STUB_KEY)
        )
    value = result.result
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "".join(item.text or "" for item in value if getattr(item, "type", None) == "text")
    return _json(value) or "" if value is not None else ""


def hosted_status(value: str | None) -> Literal["success", "failed", "interrupted", "unknown"]:
    match normalize_hosted_tool_status(value).value:
        case "completed":
            return "success"
        case "failed":
            return "failed"
        case "interrupted":
            return "interrupted"
        case _:
            return "unknown"


def _result_status(result: Content | None) -> str:
    metadata = result.additional_properties.get(TOOL_RESULT_METADATA_KEY, {}) if result else {}
    if result is None or metadata.get(TOOL_INTERRUPTED_METADATA_KEY):
        return "interrupted"
    if tool_result_metadata_is_rejected(metadata):
        return "rejected"
    failed = tool_result_metadata_failure_state(metadata)
    if failed or result.exception:
        return "failed"
    # Repaired sub-agent results may carry only replay links, with no execution outcome.
    if failed is None and TOOL_RESULT_FACTS_KEY not in result.additional_properties:
        return "unknown"
    return "success"


def request_result_facts(item: Content) -> dict[str, Any]:
    """Persisted facts of a stored tool result; anything not recorded stays unknown."""
    props = item.additional_properties
    facts: dict[str, Any] = {
        "kind": read_tool_result_fact(props, "kind", str),
        "target_binding_id": read_tool_result_fact(props, "target_binding_id", str),
        "truncated": read_tool_result_fact(props, "truncated", bool),
        "withheld": read_tool_result_fact(props, "withheld", bool),
    }
    if (status := _result_status(item)) != "unknown":
        facts["status"] = status
    return facts


class HostedProjection:
    """One provider-neutral pairing for observation and request replay."""

    def __init__(self, messages: Sequence[Message]) -> None:
        from chrys.service.agent_middleware.events.hosted_tools import (
            HostedToolResultOp,
            HostedToolStartOp,
            ResponsePresentationPlan,
        )

        self.calls: dict[tuple[int, int], ObservedCall] = {}
        self.results: dict[tuple[int, int], tuple[ObservedCall, HostedToolView]] = {}
        occurrences: dict[int, ObservedCall] = {}
        for operation in ResponsePresentationPlan.from_messages(messages).operations:
            position = operation.order[:2]
            view = operation.view
            if isinstance(operation, HostedToolStartOp):
                # Provider ids can be absent or reused. The landed message id
                # survives replay; older unstamped history has only its position.
                index, offset = position
                owner = read_analytics_item_id(messages[index].additional_properties) or str(index)
                call = ObservedCall(
                    f"{owner}:hosted:{offset}",
                    view.provider_call_id,
                    view.tool_name or view.display_title,
                    _json(view.arguments) if view.arguments else None,
                    hosted=True,
                )
                occurrences[operation.occurrence_ordinal] = self.calls[position] = call
            elif isinstance(operation, HostedToolResultOp):
                self.results[position] = occurrences[operation.occurrence_ordinal], view


@dataclass(slots=True)
class _PendingCall:
    proposal: ObservedCall
    executed_arguments: str | None = None


class ExtensionEvents:
    """One version chain per live conversation, serialized across parallel completions."""

    def __init__(self, instances: dict[BoundRuntime, Any], *, managed_observers: dict[str, str] | None = None) -> None:
        self._instances = instances
        self.managed_observers = managed_observers or {}
        self._lock = asyncio.Lock()
        self._budget = _STEP_SECONDS
        self._awaiting_reply = False
        self.version = new_analytics_id()
        self.history = extension_state.EventHistory()
        self._pending: dict[int, _PendingCall] = {}
        self._interrupted_reply: str | None = None
        self._attempt: list[str] = []
        self._invalid: list[str] = []
        self._activation_events: dict[str, None] | None = None
        self._activation_inputs: dict[str, None] | None = None
        self.pending_resets: set[str] = set()
        # A reset can succeed before the first request replacing the stale context is accepted.
        self.invalid_context: dict[str, str] = {}

    def begin_activation(self) -> None:
        """Start tracking live events for a workflow loop activation that may roll back whole."""
        self._attempt.clear()
        self._activation_events = {}
        self._activation_inputs = {}

    def end_activation(self) -> None:
        """Stop tracking activation-scoped events after commit or teardown."""
        self._attempt.clear()
        self._activation_events = None
        self._activation_inputs = None

    def rollback_activation(self, *, inputs: tuple[str, ...] = ()) -> None:
        """Queue invalidation for every still-live event emitted during this activation.

        Covers all passes within the activation (including mid-activation retries) while
        leaving earlier committed iterations intact. Tracking remains active so a restarted
        fresh attempt of the same activation can also be rolled back if needed.
        """
        tracked_inputs = tuple(self._activation_inputs) if self._activation_inputs is not None else ()
        all_inputs = tuple(dict.fromkeys((*tracked_inputs, *inputs)))
        if all_inputs:
            self.history.withdraw((), inputs=all_inputs)
        if self._activation_inputs is not None:
            self._activation_inputs.clear()
        tracked_events = tuple(self._activation_events) if self._activation_events is not None else ()
        if self._activation_events is not None:
            self._activation_events.clear()
        live = tuple(dict.fromkeys((*tracked_events, *self._attempt)))
        if live:
            existing = set(self._invalid)
            self._invalid.extend(event_id for event_id in live if event_id not in existing)
        self._attempt.clear()
        self._pending.clear()
        self._interrupted_reply = None

    async def _emit(
        self, kind: type[Observation], /, *, event_id: str | None = None, retry_resets: bool = False, **fields: Any
    ) -> str:
        origin = current_invocation_origin.get()
        identity = event_id or new_analytics_id()
        if origin is None or origin.kind == "side_question":
            return identity
        async with self._lock:
            self.version = new_analytics_id()
            if kind is HistoryChange:
                # Invalidations and their retries have their own deadline after a slow tool batch.
                self._budget = _STEP_SECONDS
                self._awaiting_reply = False
            if kind in (ModelReply, ObservedResult):
                self._attempt.append(identity)
                if self._activation_events is not None:
                    self._activation_events[identity] = None
            elif kind is UserInput and self._activation_inputs is not None:
                self._activation_inputs[identity] = None
            for bound, instance in self._instances.items():
                name = bound.extension_id
                resetting = kind is HistoryChange and name in self.pending_resets
                if retry_resets and not resetting:
                    continue
                payload = {"reason": "rebuild", "reset": True} if resetting else fields
                failed = False
                for callback in bound.observers:
                    if callback.event is kind:
                        context = replace(
                            bound.context,
                            invocation_type=origin.kind,
                            invocation_id=origin.invocation_id,
                            runtime=instance,
                        )
                        result = await self._invoke(
                            bound,
                            callback,
                            kind(context=context, event_id=identity, history_version=self.version, **payload),
                        )
                        failed |= result is _FAILED
                if kind is HistoryChange and bound.authorization:
                    if failed and (
                        payload.get("reset") or payload.get("invalidated_ids") or payload.get("removed_hook_notices")
                    ):
                        self.pending_resets.add(name)
                        self.invalid_context[name] = identity
                    elif resetting:
                        self.pending_resets.discard(name)
        return identity

    async def _invoke(self, bound: BoundRuntime, callback: ObserverDeclaration, event: Observation) -> Any:
        if self._budget <= 0:
            logger.warning("Extension observation budget exhausted at %s", type(event).__name__)
            return _FAILED
        loop = asyncio.get_running_loop()
        started = loop.time()
        try:
            async with asyncio.timeout(min(callback.timeout, self._budget)):
                with (
                    extension_callback(),
                    model_context(event.context, bound.extension_id, type(event).__name__) as ctx,
                ):
                    return await callback.func(replace(event, context=ctx))
        except Exception, SystemExit:
            logger.warning("Extension %s failed observing %s", bound.extension_id, type(event).__name__, exc_info=True)
            return _FAILED
        finally:
            self._budget -= loop.time() - started

    @property
    def producers(self) -> tuple[str, ...]:
        return tuple(
            bound.extension_id for bound in self._instances if any(c.event is ModelRequest for c in bound.observers)
        )

    async def request(
        self,
        messages: tuple[RequestMessage, ...],
        incremental: bool,
        states: dict[str, tuple[ContextState, ...]],
        visible_context: ContextView,
    ) -> list[tuple[str, Any]]:
        """Collect only the producers in states, including those with no prior targets."""
        origin = current_invocation_origin.get()
        if origin is None or origin.kind == "side_question":
            return []
        self._start_step()
        results = []
        async with self._lock:
            identity = new_analytics_id()
            for bound, instance in self._instances.items():
                if bound.extension_id not in states or bound.extension_id in self.pending_resets:
                    continue
                for callback in bound.observers:
                    if callback.event is ModelRequest:
                        context = replace(
                            bound.context,
                            invocation_type=origin.kind,
                            invocation_id=origin.invocation_id,
                            runtime=instance,
                        )
                        event = ModelRequest(
                            context,
                            identity,
                            self.version,
                            messages,
                            incremental,
                            states[bound.extension_id],
                            visible_context=visible_context,
                        )
                        value = await self._invoke(bound, callback, event)
                        if value is not _FAILED:
                            results.append((bound.extension_id, value))
        return results

    async def restore(self, record: dict[str, Any]) -> None:
        # The event cursor is shared. Never deliver a previous grant's pending events to a new observer.
        if record.get("managed_observers", {}) != self.managed_observers:
            record = {}
        self.pending_resets.update(extension_state.pending_resets(record))
        self.history = extension_state.EventHistory.load(record)
        if not is_valid_analytics_id(record.get("version")):
            await self.change("rebuild", reset=True)
            return
        self.version = record["version"]
        await self.change("restore", self.history.drain_withdrawals(), notices=self.history.drain_notices())

    def _start_step(self) -> None:
        # One budget from the first input through all parallel completions.
        # A later injection starts the next step before its reply arrives.
        if not self._awaiting_reply:
            self._budget = _STEP_SECONDS
            self._awaiting_reply = True

    async def prepare_context(self) -> None:
        await self.flush_changes()
        if self.pending_resets:
            await self._emit(HistoryChange, retry_resets=True)

    async def begin(self, messages: Sequence[Message], *, history: Sequence[Message] = ()) -> None:
        self._attempt.clear()
        await self.prepare_context()
        self._awaiting_reply = False
        self._start_step()
        origin = current_invocation_origin.get()
        if origin is None or origin.kind == "side_question":
            return
        if pending := self.history.take_pending():
            # Guided retry carries only the note. A bare retry may instead
            # have moved the last retained input out of history into messages.
            retained = [m for m in history if read_analytics_item_id(m.additional_properties) in pending]
            messages = [*retained, *messages]
        for position, message in enumerate(messages):
            if not is_human_user_message(message):
                continue
            props = message.additional_properties
            typed = props.get(HistoryMarkerKind.TYPED_TEXT_KEY)
            source = {"sub_agent": "delegation", "workflow_node": "workflow"}.get(
                origin.kind, "command" if typed is not None else "user"
            )
            key = read_analytics_item_id(props) or f"{origin.invocation_id}:{position}"
            await self.input(
                key, message.text or "", source, injected=bool(props.get(HistoryMarkerKind.INJECTED_KEY)), typed=typed
            )

    async def input(self, key: str, text: str, source: str, *, injected: bool, typed: str | None = None) -> None:
        origin = current_invocation_origin.get()
        if origin is None or origin.kind == "side_question" or not self.history.accept(key):
            return
        self._start_step()
        await self._emit(UserInput, event_id=key, text=text, source=source, injected=injected, typed_text=typed)

    def rollback(self) -> None:
        self._invalid.extend(self._attempt)
        self._attempt.clear()
        self._pending.clear()
        self._interrupted_reply = None

    def withdraw(
        self, segments: tuple[str, ...] = (), *, inputs: tuple[str, ...] = (), notices: tuple[str, ...] = ()
    ) -> None:
        self.history.withdraw(segments, inputs=inputs, notices=notices)

    async def flush_changes(self) -> None:
        withdrawn = self.history.drain_withdrawals()
        notices = self.history.drain_notices()
        if withdrawn or notices or self._invalid:
            await deliver_accepted(self._flush_changes(withdrawn, notices))

    async def _flush_changes(self, withdrawn: tuple[str, ...], notices: tuple[str, ...]) -> None:
        if withdrawn:
            withdrawn_set = set(withdrawn)
            self._attempt = [event_id for event_id in self._attempt if event_id not in withdrawn_set]
            if self._activation_events is not None:
                for event_id in withdrawn:
                    self._activation_events.pop(event_id, None)
            if self._activation_inputs is not None:
                for event_id in withdrawn:
                    self._activation_inputs.pop(event_id, None)
        if withdrawn or notices:
            await self.change("withdraw", withdrawn, notices=notices)
        if self._invalid:
            ids, self._invalid = tuple(self._invalid), []
            if self._activation_events is not None:
                for event_id in ids:
                    self._activation_events.pop(event_id, None)
            self.history.invalidate_answers(ids)
            await self.change("retry", ids)

    async def change(
        self, reason: str, ids: tuple[str, ...] = (), *, reset: bool = False, notices: tuple[str, ...] = ()
    ) -> None:
        if reset:
            self.history.reset()
            if self._activation_events is not None:
                self._activation_events.clear()
            if self._activation_inputs is not None:
                self._activation_inputs.clear()
        await self._emit(
            HistoryChange,
            reason=reason,
            invalidated_ids=ids,
            reset=reset,
            removed_hook_notices=tuple(HookNotice(n) for n in notices),
        )

    async def reply(
        self,
        response: ChatResponse,
        *,
        executable: Sequence[Content] = (),
        original: Sequence[Content] = (),
        fallback: Content | None = None,
        interrupted: bool = False,
    ) -> None:
        await self.flush_changes()
        self._start_step()
        self._awaiting_reply = False
        text: list[str] = []
        reasoning: list[str] = []
        summaries: list[str] = []
        calls: list[ObservedCall] = []
        selected = {id(item) for item in executable}
        hosted = HostedProjection(response.messages)
        # Hosted IDs come from the kept messages, so offsets match replay
        # even when a tools-off tail removed intervening local proposals.
        hosted_calls = {
            id(response.messages[index].contents[offset]): call for (index, offset), call in hosted.calls.items()
        }
        reply_id = new_analytics_id()
        contents = original or (item for msg in response.messages for item in msg.contents)
        for item in contents:
            if item.type == "text":
                if item is not fallback:
                    text.append(item.text or "")
                segment = item.additional_properties.get(ANSWER_SEGMENT_KEY)
                if isinstance(segment, str):
                    self.history.record_answer(segment, reply_id)
                if interrupted and (item.text or "").strip():
                    self._interrupted_reply = reply_id
            elif part := readable_reasoning(item):
                (summaries if part[0] == "reasoning_summary" else reasoning).append(part[1])
            elif hosted_call := hosted_calls.get(id(item)):
                calls.append(hosted_call)
            elif item.type == "function_call" and not item.informational_only:
                call = _proposal(item, discarded=id(item) not in selected)
                calls.append(call)
                if not call.discarded:
                    self._pending[id(item)] = _PendingCall(call)
        await self._emit(
            ModelReply,
            event_id=reply_id,
            text="".join(text),
            reasoning=tuple(reasoning),
            summaries=tuple(summaries),
            calls=tuple(calls),
            fallback=fallback.text if fallback else None,
        )
        for call, view in hosted.results.values():
            await self._emit(
                ObservedResult,
                call=call,
                executed_arguments=None,
                text=view.result_text,
                status=hosted_status(view.status),
                exit_code=view.metadata.get("exit_code"),
            )

    async def settle_pending(self, retained_segments: Callable[[], frozenset[str]]) -> None:
        # The projector owns what survives a stop, including partially shown
        # replies. A segment ID alone does not mean it was displayed.
        reply, self._interrupted_reply = self._interrupted_reply, None
        if reply is not None and reply in self._attempt and self.history.reconcile_answer(reply, retained_segments()):
            self._attempt.remove(reply)
        if self._pending or reply is not None:
            await deliver_accepted(self._settle_pending())

    async def _settle_pending(self) -> None:
        pending, self._pending = self._pending, {}
        for call in pending.values():
            await self._emit(
                ObservedResult,
                call=call.proposal,
                executed_arguments=call.executed_arguments,
                text="",
                status="interrupted",
            )

        await self.flush_changes()

    def dispatched(self, call: Content, arguments: object) -> None:
        pending = self._pending.get(id(call))
        if pending is None:
            pending = self._pending[id(call)] = _PendingCall(_proposal(call))
        try:
            pending.executed_arguments = encode_json_like(arguments)
        except Exception:
            logger.warning("Could not serialize dispatched arguments for %s", call.name, exc_info=True)
            pending.executed_arguments = None

    async def completed(self, call: Content, result: Content | None) -> None:
        pending = self._pending.pop(id(call), None)
        metadata = result.additional_properties.get(TOOL_RESULT_METADATA_KEY, {}) if result else {}
        status = _result_status(result)
        properties = result.additional_properties if result else {}
        truncated = read_tool_result_fact(properties, "truncated", bool) is True
        withheld = read_tool_result_fact(properties, "withheld", bool) is True
        kind = read_tool_result_fact(properties, "kind", str)
        target = read_tool_result_fact(properties, "target_binding_id", str)
        code = process_exit_code_from_metadata(metadata)
        await self._emit(
            ObservedResult,
            call=pending.proposal if pending else _proposal(call),
            executed_arguments=pending.executed_arguments if pending else None,
            text=_text(result),
            status=status,
            truncated=truncated,
            withheld=withheld,
            exit_code=code if code is not None else shell_exit_code_from_metadata(metadata),
            kind=kind,
            target_binding_id=target,
        )
