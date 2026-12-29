# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Map Chrys backend events to ACP session updates."""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from acp import schema as acp_schema
from acp.helpers import (
    start_tool_call,
    tool_content,
    update_tool_call,
)

from chrys.app.acp.errors import english_hint
from chrys.app.acp.json_values import to_json_object
from chrys.foundation.events.types import (
    Event,
    InvocationAborted,
    InvocationCascadeAborted,
    InvocationCompactionCommitted,
    InvocationCompactionFinished,
    InvocationCompactionStarted,
    InvocationContentDelta,
    InvocationContentFinished,
    InvocationDelegationsDrained,
    InvocationEvent,
    InvocationPaused,
    InvocationProgress,
    InvocationResumed,
    InvocationRetryAttempt,
    InvocationSettled,
    InvocationStarted,
    InvocationSteered,
    InvocationToolCallArgsUpdated,
    InvocationToolCallProgress,
    InvocationToolCallResult,
    InvocationToolCallStart,
    InvocationToolCallStatusUpdated,
    SessionSaved,
    SessionTitleUpdated,
    TodoListUpdated,
    UsageUpdate,
)
from chrys.foundation.hosted_tools import HostedToolStatus, normalize_hosted_tool_status
from chrys.foundation.tool_kinds import (
    KIND_ASK_USER,
    KIND_DOC_CONVERTER,
    KIND_FILESYSTEM_READ,
    KIND_FILESYSTEM_WRITE,
    KIND_MCP,
    KIND_SEARCH,
    KIND_SHELL,
    KIND_SUB_AGENT,
    KIND_WEB_FETCH,
    KIND_WEB_SEARCH,
)

from .tool_status import tool_result_failed

if TYPE_CHECKING:
    from collections.abc import Sequence

    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.foundation.models.todos import TodoItem

logger = logging.getLogger(__name__)

SessionUpdate = (
    acp_schema.AgentMessageChunk
    | acp_schema.AgentThoughtChunk
    | acp_schema.ToolCallStart
    | acp_schema.ToolCallProgress
    | acp_schema.SessionInfoUpdate
    | acp_schema.UsageUpdate
    | acp_schema.AgentPlanUpdate
)


def with_chrys_metadata(meta: dict[str, Any] | None, chrys: dict[str, Any]) -> dict[str, Any]:
    """Merge *chrys* into an update's ``_meta`` without dropping its siblings.

    ACP reserves ``_meta`` for the agent, but it is one shared object: a
    client's own keys and any other extension's go in the same place. Two
    Chrys writers (hosted-tool facts, the turn context) therefore merge onto
    the existing ``chrys`` object rather than replacing it.
    """
    metadata = dict(meta or {})
    existing = metadata.get("chrys")
    merged = dict(existing) if isinstance(existing, dict) else {}
    merged.update(chrys)
    metadata["chrys"] = merged
    return metadata


def with_hosted_metadata[UpdateT: acp_schema.ToolCallStart | acp_schema.ToolCallProgress](
    update: UpdateT,
    *,
    provider_hosted: bool,
    hosted_family: str,
    provider: str,
    provider_item_type: str,
    provider_call_id: str,
    provider_status: str,
) -> UpdateT:
    """Attach the Chrys hosted-tool extension to one ACP tool update."""
    if not provider_hosted:
        return update
    chrys = {
        "providerHosted": True,
        "hostedFamily": hosted_family,
        "provider": provider,
        "providerItemType": provider_item_type,
        "providerCallId": provider_call_id,
        "providerStatus": provider_status,
    }
    update.field_meta = with_chrys_metadata(
        update.field_meta, {key: value for key, value in chrys.items() if value is True or value != ""}
    )
    return update


def _hosted_image_blocks(image_contents: Sequence[Any]) -> list[Any]:
    """Project hosted image contents into ACP content blocks."""
    blocks: list[Any] = []
    for image in image_contents:
        uri = getattr(image, "uri", None) or ""
        media_type = getattr(image, "media_type", None)
        if uri.startswith("data:") and ";base64," in uri:
            prefix, data = uri.split(",", 1)
            mime = media_type or prefix.removeprefix("data:").removesuffix(";base64")
            blocks.append(
                tool_content(acp_schema.ImageContentBlock(type="image", data=data, mimeType=mime or "image/png"))
            )
        elif uri:
            blocks.append(
                tool_content(
                    acp_schema.ResourceContentBlock(
                        type="resource_link",
                        name=getattr(image, "name", None) or getattr(image, "file_id", None) or "Hosted image",
                        uri=uri,
                        mimeType=media_type,
                    )
                )
            )
    return blocks


def _hosted_artifact_blocks(artifacts: Sequence[dict[str, Any]]) -> list[Any]:
    """Project hosted artifact descriptors into ACP content blocks.

    Only a real URI becomes a resource_link; a name-only artifact (OpenAI
    hosted_file carries just file_id and filename) is not addressable and
    falls back to text.
    """
    blocks: list[Any] = []
    for artifact in artifacts:
        uri = str(artifact.get("path") or "")
        name = str(artifact.get("name") or "") or str(artifact.get("id") or "")
        mime = str(artifact.get("mime") or "") or None
        if not uri:
            label = name or "Hosted artifact"
            detail = f"{label} ({mime})" if mime else label
            blocks.append(tool_content(acp_schema.TextContentBlock(type="text", text=f"Hosted artifact: {detail}")))
            continue
        size = artifact.get("size")
        blocks.append(
            tool_content(
                acp_schema.ResourceContentBlock(
                    type="resource_link",
                    name=name or uri,
                    uri=uri,
                    mimeType=mime,
                    size=size if isinstance(size, int) and not isinstance(size, bool) else None,
                )
            )
        )
    return blocks


def _tool_result_content_blocks(event: InvocationToolCallResult) -> list[Any]:
    """Project a live result's structured payloads like persisted history does.

    Image-only hosted results (image generation, code-interpreter plots) have
    no result text; without these blocks they complete with nothing visible
    until the session is reloaded.  Local results stay text-only: their
    images address the model, not the ACP client.
    """
    blocks: list[Any] = []
    if event.result:
        blocks.append(tool_content(acp_schema.TextContentBlock(type="text", text=event.result)))
    if not event.provider_hosted:
        return blocks
    blocks.extend(_hosted_image_blocks(event.image_contents))
    blocks.extend(_hosted_artifact_blocks(event.artifacts))
    return blocks


def plan_update_for_todos(items: Sequence[TodoItem]) -> acp_schema.AgentPlanUpdate:
    """AgentPlanUpdate replacing the client's whole plan (empty = clear).

    ``sessionUpdate`` is a REQUIRED aliased discriminator and
    ``PlanEntry.priority`` has no default — omitting either fails pydantic
    validation and no plan update reaches the client.
    """
    return acp_schema.AgentPlanUpdate(
        sessionUpdate="plan",
        entries=[acp_schema.PlanEntry(content=item.content, priority="medium", status=item.status) for item in items],
    )


def session_title_info_update(event: SessionTitleUpdated) -> acp_schema.SessionInfoUpdate:
    """SessionInfoUpdate for a title change.

    Sends the resolved display title: clearing a custom title falls back
    to the generated/first-message title rather than clearing the client's
    label.  Only a session with no title at all maps to null, which ACP
    defines as "clear the title" — clients fall back to their own default
    naming until the next update supplies one.
    """
    return acp_schema.SessionInfoUpdate(
        sessionUpdate="session_info_update",
        title=event.display_title or None,
        updatedAt=event.timestamp.isoformat(),
    )


@dataclass(slots=True)
class _DelegationCard:
    parent: InvocationOrigin | None
    call_id: str
    alias: str
    stopping: bool = False
    ended: bool = False
    unsent: bool = False


def delegation_terminal_update(
    call_id: str,
    run_id: str,
    alias: str,
    status: str,
    card_text: str,
    cancel_source: str,
    *,
    unsent: bool = False,
    blocks: Sequence[Any] = (),
) -> acp_schema.ToolCallProgress:
    """Use the same approved answer and terminal status for live and replayed cards."""
    label = status
    if status == "cancelled":
        label = "interrupted" if cancel_source == "parent" else "stopped"
    elif status == "unknown":
        label = "status unavailable"
    title = f"Sub-agent {alias} · {label}" + (" · not included in reply" if unsent else "")
    text = card_text or ("Status unavailable." if status == "unknown" else "Details unavailable.")
    update = update_tool_call(
        call_id,
        title=title,
        status="completed" if status == "completed" else "failed",
        raw_output=text,
        content=[_text_tool_content(text), *blocks],
    )
    update.field_meta = with_chrys_metadata(
        None,
        {
            "runId": run_id,
            "status": status,
            "profile": alias,
            **({"cancelSource": cancel_source} if cancel_source else {}),
            **({"reportUnsent": True} if unsent else {}),
        },
    )
    return update


class AcpEventBridge:
    """Stateful projection from Chrys events into ACP updates."""

    def __init__(self) -> None:
        self._delegations: dict[str, _DelegationCard] = {}
        self._sub_agent_parents: dict[str, str] = {}
        self._tool_kinds_by_call_id: dict[str, str] = {}
        # The main turn's tool calls not ended yet: a steer cancels them with
        # no result to end their cards, so the bridge ends them itself.
        self._open_tool_calls: dict[str, None] = {}
        # Structured blocks already pushed by hosted progress updates. An ACP
        # content field replaces the card's whole collection, so a later
        # status-only update must re-send these or they vanish.
        self._hosted_progress_images: dict[str, list[Any]] = {}
        # Sub-agent hosted blocks accumulate per invocation and ride EVERY
        # parent-card note until the final parent update: all notes share one
        # parent card, so any note that omits them wipes them.
        self._sub_agent_hosted_blocks: dict[str, dict[str, list[Any]]] = {}
        self.workflow_run_id: str | None = None
        # The turn every update this bridge emits is labelled with. Set by
        # ``begin_turn`` from the first ``TurnStarted``; None until then, so
        # updates that precede any turn carry no turn context.
        self._turn_id: str | None = None
        self._turn_number: int | None = None
        # The message id of each open content segment. ACP groups chunks into
        # one message by this id, and the backend's segment is that message:
        # a tool call, a change of channel or a new response starts another.
        self._segment_message_ids: dict[str, str] = {}
        # The message id of every answer segment the main turn sent, kept
        # after the segment ends: a retry or steer may withdraw it.
        self._answer_message_ids: dict[str, str] = {}

    def begin_turn(self, turn_id: str, turn_number: int) -> None:
        """Label every later update with the turn that opened.

        Called from the first ``TurnStarted`` of a prompt loop. Both the live
        updates and the replay of the same session carry this pair, so a
        client can join them without guessing.
        """
        self._turn_id = turn_id
        self._turn_number = turn_number
        self._segment_message_ids.clear()

    @property
    def turn_id(self) -> str | None:
        """Identity of the turn this bridge is labelling, if one opened."""
        return self._turn_id

    @property
    def answer_message_ids(self) -> dict[str, str]:
        """The ``messageId`` each answer segment of the main turn went out as, by segment id."""
        return dict(self._answer_message_ids)

    def take_answer_message_ids(self, segment_ids: tuple[str, ...]) -> list[str]:
        """The ``messageId``s withdrawn answer segments went out as, forgotten here so nothing names them again."""
        return [message_id for segment in segment_ids if (message_id := self._answer_message_ids.pop(segment, None))]

    def _turn_meta(self) -> dict[str, Any]:
        if self._turn_id is None:
            return {}
        meta: dict[str, Any] = {"turnId": self._turn_id}
        if self._turn_number is not None:
            meta["turnNumber"] = self._turn_number
        return meta

    def accepts(self, event: Event) -> bool:
        """Apply the same routing and finality rules to standard updates and Chrys notifications."""
        if not isinstance(event, InvocationEvent) or event.origin.kind != "sub_agent":
            return True
        card = self._delegations.get(event.origin.invocation_id)
        if card is None:
            return True
        if card.ended or card.parent != event.origin.parent:
            return False
        if isinstance(event, (InvocationAborted, InvocationCascadeAborted)):
            return False  # Only settlement closes a live async card.
        if (
            isinstance(event, (InvocationStarted, InvocationProgress, InvocationPaused, InvocationSettled))
            and event.parent_call_id
            and event.parent_call_id != card.call_id
        ):
            return False
        return not card.stopping or isinstance(event, InvocationSettled)

    def _end_delegation(
        self, run_id: str, card: _DelegationCard, result: InvocationSettled | None
    ) -> acp_schema.ToolCallProgress:
        card.ended = True
        update = delegation_terminal_update(
            card.call_id,
            run_id,
            card.alias,
            result.status if result else "unknown",
            result.card_text if result else "",
            result.cancel_source if result else "",
            blocks=self._sub_agent_blocks_for_invocation(run_id),
        )
        self._sub_agent_parents.pop(run_id, None)
        self._sub_agent_hosted_blocks.pop(run_id, None)
        self._open_tool_calls.pop(card.call_id, None)
        self._tool_kinds_by_call_id.pop(card.call_id, None)
        return update

    def _drain_delegations(self, event: InvocationDelegationsDrained) -> list[SessionUpdate]:
        updates: list[SessionUpdate] = []
        for result in event.settlements:
            if result.origin.parent == event.origin and self.accepts(result):
                updates.extend(self._sub_agent_updates(result))
        for run_id, card in self._delegations.items():
            if card.parent != event.origin:
                continue
            if not card.ended:
                updates.append(self._end_delegation(run_id, card, None))
            if run_id in event.unsent_ids and not card.unsent:
                # Sparse patch: the final content and status already reached the client.
                card.unsent = True
                updates.append(
                    acp_schema.ToolCallProgress(
                        sessionUpdate="tool_call_update",
                        toolCallId=card.call_id,
                        field_meta=with_chrys_metadata(None, {"runId": run_id, "reportUnsent": True}),
                    )
                )
        return updates

    def updates_for_event(self, event: Event) -> list[SessionUpdate]:
        """Return ACP updates for one Chrys event."""
        if not self.accepts(event):
            return []
        updates = self._project_event(event)
        turn_meta = self._turn_meta()
        if turn_meta:
            for update in updates:
                update.field_meta = with_chrys_metadata(update.field_meta, turn_meta)
        return updates

    def resume_tool_call_update(self, call_id: str) -> acp_schema.ToolCallProgress | None:
        """Restore an open main-agent tool card to ``in_progress`` after permission is allowed.

        Returns ``None`` when *call_id* does not name an open main-agent card
        (sub-agent calls and forwarded ACP permissions own no standard card).
        """
        if not call_id or call_id not in self._open_tool_calls:
            return None
        update = update_tool_call(call_id, status="in_progress")
        turn_meta = self._turn_meta()
        if turn_meta:
            update.field_meta = with_chrys_metadata(update.field_meta, turn_meta)
        return update

    def _content_chunk(
        self, event: InvocationContentDelta
    ) -> acp_schema.AgentMessageChunk | acp_schema.AgentThoughtChunk:
        """One chunk of a content segment: answer text is a message, reasoning a thought.

        Rebuilt from the schema rather than the ``update_agent_*_text``
        helpers, which take no ``messageId``. Every chunk of one segment
        shares its id; the segment and channel ride ``_meta.chrys``.
        """
        message_id = self._segment_message_ids.get(event.segment_id)
        if message_id is None:
            message_id = self._segment_message_ids[event.segment_id] = str(uuid.uuid4())
            if event.channel == "answer":
                self._answer_message_ids[event.segment_id] = message_id
        content = acp_schema.TextContentBlock(type="text", text=event.text)
        chunk: acp_schema.AgentMessageChunk | acp_schema.AgentThoughtChunk
        if event.channel == "answer":
            chunk = acp_schema.AgentMessageChunk(
                sessionUpdate="agent_message_chunk", content=content, messageId=message_id
            )
        else:
            chunk = acp_schema.AgentThoughtChunk(
                sessionUpdate="agent_thought_chunk", content=content, messageId=message_id
            )
        chunk.field_meta = with_chrys_metadata(
            chunk.field_meta, {"segmentId": event.segment_id, "channel": event.channel}
        )
        return chunk

    def _end_open_tool_calls(self) -> list[SessionUpdate]:
        """End the tool calls a steer cancelled: no result follows them, and the prompt goes on.

        They fail, as their interrupted results in history replay.
        """
        call_ids, self._open_tool_calls = list(self._open_tool_calls), {}
        for call_id in call_ids:
            self._tool_kinds_by_call_id.pop(call_id, None)
            self._hosted_progress_images.pop(call_id, None)
        return [update_tool_call(call_id, status="failed") for call_id in call_ids]

    def _project_event(self, event: Event) -> list[SessionUpdate]:
        if isinstance(event, InvocationEvent):
            if event.origin.root.kind in {"workflow_node", "side_question"}:
                return []
            if event.origin.kind == "sub_agent":
                return self._sub_agent_updates(event)
        if isinstance(event, InvocationDelegationsDrained):
            return self._drain_delegations(event)
        if isinstance(event, InvocationContentDelta):
            if not event.text:
                return []
            return [self._content_chunk(event)]
        if isinstance(event, InvocationContentFinished):
            # Its text already streamed; a finished segment takes no more chunks.
            self._segment_message_ids.pop(event.segment_id, None)
            return []
        if isinstance(event, InvocationSteered):
            return self._end_open_tool_calls()
        if isinstance(event, InvocationToolCallStart):
            if event.call_id:
                self._tool_kinds_by_call_id[event.call_id] = event.tool_kind
                self._open_tool_calls[event.call_id] = None
            update = start_tool_call(
                event.call_id,
                tool_call_title(event.tool_name, event.tool_kind, event.args),
                kind=acp_tool_kind(event.tool_kind, event.tool_name),
                status="in_progress",
                raw_input=to_json_object(event.args),
            )
            return [
                with_hosted_metadata(
                    update,
                    provider_hosted=event.provider_hosted,
                    hosted_family=event.hosted_family,
                    provider=event.provider,
                    provider_item_type=event.provider_item_type,
                    provider_call_id=event.provider_call_id,
                    provider_status=event.provider_status,
                )
            ]
        if isinstance(event, InvocationToolCallProgress):
            text = "\n".join(event.lines)
            blocks: list[Any] = []
            if text:
                blocks.append(tool_content(acp_schema.TextContentBlock(type="text", text=text)))
            if event.provider_hosted:
                # Partial image snapshots must ship now: a transport failure
                # after this point yields only a failed status update, never a
                # terminal result carrying the images.
                image_blocks = _hosted_image_blocks(event.image_contents)
                if image_blocks:
                    self._hosted_progress_images[event.call_id] = image_blocks
                else:
                    image_blocks = self._hosted_progress_images.get(event.call_id, [])
                blocks.extend(image_blocks)
            update = update_tool_call(
                event.call_id,
                status="in_progress",
                raw_output=text,
                content=blocks or None,
            )
            return [
                with_hosted_metadata(
                    update,
                    provider_hosted=event.provider_hosted,
                    hosted_family=event.hosted_family,
                    provider=event.provider,
                    provider_item_type=event.provider_item_type,
                    provider_call_id=event.provider_call_id,
                    provider_status=event.provider_status,
                )
            ]
        if isinstance(event, InvocationToolCallArgsUpdated):
            update = update_tool_call(
                event.call_id,
                status="in_progress",
                raw_input=to_json_object(event.args),
            )
            return [
                with_hosted_metadata(
                    update,
                    provider_hosted=event.provider_hosted,
                    hosted_family=event.hosted_family,
                    provider=event.provider,
                    provider_item_type=event.provider_item_type,
                    provider_call_id=event.provider_call_id,
                    provider_status=event.provider_status,
                )
            ]
        if isinstance(event, InvocationToolCallStatusUpdated):
            status = normalize_hosted_tool_status(event.status)
            acp_status: acp_schema.ToolCallStatus = (
                "completed"
                if status is HostedToolStatus.COMPLETED
                else "failed"
                if status in {HostedToolStatus.FAILED, HostedToolStatus.INTERRUPTED}
                else "in_progress"
            )
            result_text = event.metadata.get("result_text")
            text = result_text if isinstance(result_text, str) else ""
            preserved = (
                self._hosted_progress_images.pop(event.call_id, [])
                if acp_status != "in_progress"
                else self._hosted_progress_images.get(event.call_id, [])
            )
            status_blocks = ([_text_tool_content(text)] if text else []) + preserved
            if acp_status != "in_progress":
                self._open_tool_calls.pop(event.call_id, None)
            provider_item_type = event.metadata.get("provider_item_type")
            provider_call_id = event.metadata.get("provider_call_id")
            update = update_tool_call(
                event.call_id,
                status=acp_status,
                raw_output=text or None,
                content=status_blocks or None,
            )
            return [
                with_hosted_metadata(
                    update,
                    provider_hosted=event.provider_hosted,
                    hosted_family=event.hosted_family,
                    provider=event.provider,
                    provider_item_type=provider_item_type if isinstance(provider_item_type, str) else "",
                    provider_call_id=provider_call_id if isinstance(provider_call_id, str) else "",
                    provider_status=event.provider_status,
                )
            ]
        if isinstance(event, InvocationToolCallResult):
            if event.metadata.get("sub_agent_async") is True:
                return []  # Admission is not the parent card's terminal result, even if it arrives late.
            self._hosted_progress_images.pop(event.call_id, None)
            self._open_tool_calls.pop(event.call_id, None)
            tool_kind = self._tool_kinds_by_call_id.pop(event.call_id, "") if event.call_id else ""
            provider_status = normalize_hosted_tool_status(event.provider_status)
            status = (
                "failed"
                if provider_status in {HostedToolStatus.FAILED, HostedToolStatus.INTERRUPTED}
                or tool_result_failed(
                    event.result,
                    event.metadata,
                    tool_kind=tool_kind,
                    tool_name=event.tool_name,
                )
                else "completed"
            )
            content_blocks = _tool_result_content_blocks(event)
            # The final parent update replaces the card's content too: attach
            # the owning invocation's accumulated hosted blocks before
            # dropping it.  call_id alone is ambiguous — per-run counters can
            # collide across concurrent sub-agents.
            invocation_id = event.metadata.get("sub_agent_invocation_id")
            if isinstance(invocation_id, str) and invocation_id:
                content_blocks.extend(self._sub_agent_blocks_for_invocation(invocation_id))
                self._sub_agent_parents.pop(invocation_id, None)
                self._sub_agent_hosted_blocks.pop(invocation_id, None)
            update = update_tool_call(
                event.call_id,
                status=status,
                raw_output=event.result,
                content=content_blocks or None,
            )
            return [
                with_hosted_metadata(
                    update,
                    provider_hosted=event.provider_hosted,
                    hosted_family=event.hosted_family,
                    provider=event.provider,
                    provider_item_type=event.provider_item_type,
                    provider_call_id=event.provider_call_id,
                    provider_status=event.provider_status,
                )
            ]
        if isinstance(event, UsageUpdate):
            # Standard ACP UsageUpdate represents the session-window gauge.
            # Sub-agent UsageUpdates (``usage_source_id`` set to the sub-agent
            # invocation id rather than the session id) must NOT replace it —
            # otherwise standard ACP clients see the session gauge flicker
            # between parent and sub-agent contexts.  The richer
            # ``chrys/usage_update`` extension notification still carries the
            # sub-agent event for clients that want it.
            if event.usage_source_id and event.usage_source_id != event.session_id:
                return []
            return [
                acp_schema.UsageUpdate(
                    sessionUpdate="usage_update",
                    used=max(0, event.total_tokens or event.local_tokens),
                    size=max(0, event.max_context_tokens),
                )
            ]
        if isinstance(event, SessionSaved):
            return [
                acp_schema.SessionInfoUpdate(
                    sessionUpdate="session_info_update",
                    updatedAt=event.timestamp.isoformat(),
                )
            ]
        if isinstance(event, SessionTitleUpdated):
            return [session_title_info_update(event)]
        if isinstance(event, TodoListUpdated):
            return [plan_update_for_todos(event.items)]
        return []

    def _sub_agent_updates(self, event: InvocationEvent) -> list[SessionUpdate]:
        run_id = event.origin.invocation_id
        if (isinstance(event, InvocationStarted) and event.asynchronous) or (
            isinstance(event, (InvocationProgress, InvocationPaused, InvocationSettled)) and event.parent_call_id
        ):
            alias = event.agent_name if isinstance(event, InvocationProgress) else event.tool_name or event.agent_name
            card = self._delegations.setdefault(
                run_id, _DelegationCard(event.origin.parent, event.parent_call_id, alias)
            )
            self._sub_agent_parents[run_id] = card.call_id
            # Delegations have their own terminal event. A steer must not also bulk-close them.
            self._open_tool_calls.pop(card.call_id, None)
            if isinstance(event, InvocationSettled):
                card.alias = alias or card.alias
                return [self._end_delegation(run_id, card, event)]
            if isinstance(event, InvocationProgress) and event.stopping:
                card.stopping = True
                return self._sub_agent_note(run_id, f"Sub-agent {card.alias} stopping.")
            if isinstance(event, InvocationStarted):
                return self._sub_agent_note(run_id, f"Sub-agent {event.agent_name} started.")
        if isinstance(event, InvocationStarted):
            self._sub_agent_parents[event.origin.invocation_id] = event.parent_call_id
            return [
                update_tool_call(
                    event.parent_call_id,
                    status="in_progress",
                    raw_output=f"Sub-agent {event.agent_name} started.",
                    content=[_text_tool_content(f"Sub-agent {event.agent_name} started.")],
                )
            ]
        if isinstance(event, InvocationToolCallStart):
            return self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} started tool {event.tool_name}.",
            )
        if isinstance(event, InvocationToolCallArgsUpdated):
            return self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} updated tool {event.tool_name} arguments.",
            )
        if isinstance(event, InvocationToolCallProgress):
            text = "\n".join(event.lines) or f"Sub-agent {event.agent_name} tool {event.tool_name} is running."
            if event.provider_hosted:
                image_blocks = _hosted_image_blocks(event.image_contents)
                if image_blocks:
                    self._sub_agent_hosted_blocks.setdefault(event.origin.invocation_id, {})[event.call_id] = (
                        image_blocks
                    )
            return self._sub_agent_note(event.origin.invocation_id, text)
        if isinstance(event, InvocationToolCallStatusUpdated):
            return self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} tool {event.tool_name}: {event.status}.",
            )
        if isinstance(event, InvocationToolCallResult):
            if event.provider_hosted:
                # The terminal payload is authoritative for its call: replace
                # any partial snapshot, or clear it when nothing structured
                # survived to the terminal result.
                result_blocks = _hosted_image_blocks(event.image_contents) + _hosted_artifact_blocks(event.artifacts)
                calls = self._sub_agent_hosted_blocks.setdefault(event.origin.invocation_id, {})
                if result_blocks:
                    calls[event.call_id] = result_blocks
                else:
                    calls.pop(event.call_id, None)
            # Each note replaces the parent card's content, and a nested result can be a whole file: the card
            # shows its first line, and the extension notification carries the full result.
            preview = _result_preview(event.result)
            return self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} completed tool {event.tool_name}" + (f": {preview}" if preview else "."),
            )
        if isinstance(event, InvocationProgress):
            usage_parts: list[str] = []
            if event.total_usage_tokens:
                usage_parts.append(f"{event.total_usage_tokens} total token(s)")
            if event.usage_unreported_attempts:
                usage_parts.append(f"{event.usage_unreported_attempts} unreported attempt(s)")
            usage = f", {', '.join(usage_parts)}" if usage_parts else ""
            return self._sub_agent_note(
                event.origin.invocation_id,
                (
                    f"Sub-agent {event.agent_name}: {event.tool_call_count} tool call(s), "
                    f"{event.total_tokens} context token(s){usage}."
                ),
            )
        if isinstance(event, InvocationRetryAttempt):
            return self._sub_agent_note(
                event.origin.invocation_id,
                (f"Sub-agent {event.agent_name} retry {event.attempt}/{event.max_attempts}: {event.message}"),
            )
        if isinstance(event, InvocationCompactionStarted):
            return self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} compacting conversation...",
            )
        if isinstance(event, InvocationCompactionFinished):
            if event.outcome == "ok":
                text = f"Sub-agent {event.agent_name} compacted conversation."
                if event.format_violation:
                    text += f" Summary format warning: {event.format_violation}."
            elif event.outcome == "canceled":
                text = f"Sub-agent {event.agent_name} compaction interrupted."
            elif event.failure_reason:
                text = f"Sub-agent {event.agent_name} compaction failed ({event.failure_reason})."
            else:
                text = f"Sub-agent {event.agent_name} compaction failed."
            return self._sub_agent_note(event.origin.invocation_id, text)
        if isinstance(event, InvocationCompactionCommitted):
            # Deliberately silent in the human-facing note stream — the
            # finished note above already narrated the outcome.  Structured
            # consumers distinguish committed from abandoned rounds via the
            # ACP server's chrys/sub_agent_compaction_committed extension
            # notification instead.
            return []
        if isinstance(event, InvocationPaused):
            reason = event.last_error or event.reason
            if event.parent_call_id:
                reason = english_hint(event.last_error_display, event.last_error_hint) or {
                    "stream_stall": "Stream stalled.",
                    "last_words": "Compaction failed.",
                    "acp_transport": "External ACP transport interrupted.",
                }.get(event.reason, "Subagent execution failed.")
            return self._sub_agent_note(run_id, f"Sub-agent {event.agent_name} paused: {reason}")
        if isinstance(event, InvocationResumed):
            return self._sub_agent_note(event.origin.invocation_id, f"Sub-agent {event.agent_name} resumed.")
        if isinstance(event, InvocationAborted):
            updates = self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} aborted: {event.last_error}",
                status="failed",
            )
            self._sub_agent_parents.pop(event.origin.invocation_id, None)
            self._sub_agent_hosted_blocks.pop(event.origin.invocation_id, None)
            return updates
        if isinstance(event, InvocationCascadeAborted):
            updates = self._sub_agent_note(
                event.origin.invocation_id,
                f"Sub-agent {event.agent_name} cancelled.",
                status="failed",
            )
            self._sub_agent_parents.pop(event.origin.invocation_id, None)
            self._sub_agent_hosted_blocks.pop(event.origin.invocation_id, None)
            return updates
        return []

    def _sub_agent_note(
        self,
        invocation_id: str,
        text: str,
        *,
        status: acp_schema.ToolCallStatus | None = "in_progress",
    ) -> list[SessionUpdate]:
        parent_call_id = self._sub_agent_parents.get(invocation_id)
        if not parent_call_id:
            return []
        # Every note replaces the parent card's whole content collection, so
        # the accumulated hosted blocks must ride along or this note wipes
        # them.  Scope strictly to this invocation: parent call_ids are
        # per-run counters and can collide across concurrent sub-agents.
        update = update_tool_call(
            parent_call_id,
            status=status,
            raw_output=text,
            content=[_text_tool_content(text), *self._sub_agent_blocks_for_invocation(invocation_id)],
        )
        if card := self._delegations.get(invocation_id):
            update.field_meta = with_chrys_metadata(None, {"runId": invocation_id, "profile": card.alias})
        return [update]

    def _sub_agent_blocks_for_invocation(self, invocation_id: str) -> list[Any]:
        blocks: list[Any] = []
        for call_blocks in self._sub_agent_hosted_blocks.get(invocation_id, {}).values():
            blocks.extend(call_blocks)
        return blocks


def _text_tool_content(text: str) -> acp_schema.ContentToolCallContent:
    return tool_content(acp_schema.TextContentBlock(type="text", text=text))


_TITLE_MAX_CHARS = 160


def _clamp_title(text: str) -> str:
    return text if len(text) <= _TITLE_MAX_CHARS else text[: _TITLE_MAX_CHARS - 1] + "…"


def _result_preview(result: str) -> str:
    """A nested tool result's first non-empty line, clamped like a title."""
    return _clamp_title(next((line.strip() for line in result.splitlines() if line.strip()), ""))


def tool_call_title(tool_name: str, tool_kind: str, args: object, *, intent_summary: str = "") -> str:
    """Human title for a tool call surfaced to ACP clients.

    Shell calls are titled by the command itself (first non-empty line,
    clamped) per the convention established ACP agents follow, so clients
    render something informative instead of a generic verb + tool name —
    the shell tool's name is the bare shell binary ("zsh"), which carries
    no information. Truncation only ever drops characters PAST position
    120: a chrys parent's approval dialog probes the first 120 title chars
    for containment in the arg values to suppress a title that merely
    repeats the ``command`` argument, and an ellipsis inside the probe
    window would defeat that dedup.
    """
    if summary := intent_summary.strip():
        return _clamp_title(" ".join(summary.split()))
    if isinstance(args, dict):
        if tool_kind == KIND_SHELL:
            command = args.get("command")
            if isinstance(command, str):
                first_line = next((line.strip() for line in command.splitlines() if line.strip()), "")
                if first_line:
                    return _clamp_title(first_line)
        elif tool_kind in {KIND_FILESYSTEM_READ, KIND_FILESYSTEM_WRITE}:
            path = args.get("path")
            if isinstance(path, str) and path.strip():
                if tool_kind == KIND_FILESYSTEM_WRITE and tool_name == "delete_session_tmp":
                    return _clamp_title(f"Delete {path.strip()}")
                return _clamp_title(path.strip())
    return _clamp_title(tool_name.replace("_", " ").strip()) or "Tool call"


def acp_tool_kind(tool_kind: str, tool_name: str = "") -> acp_schema.ToolKind:
    """Map a Chrys tool kind to the closest ACP presentation kind."""
    if tool_kind == KIND_FILESYSTEM_READ:
        return "read"
    if tool_kind == KIND_FILESYSTEM_WRITE:
        return "delete" if tool_name == "delete_session_tmp" else "edit"
    if tool_kind == KIND_SHELL:
        return "execute"
    if tool_kind == KIND_SEARCH:
        return "search"
    if tool_kind == KIND_WEB_SEARCH:
        return "search"
    if tool_kind == KIND_WEB_FETCH:
        return "fetch"
    if tool_kind == KIND_SUB_AGENT:
        return "other"
    if tool_kind in {KIND_ASK_USER, KIND_MCP, KIND_DOC_CONVERTER}:
        return "other"
    return "other"
