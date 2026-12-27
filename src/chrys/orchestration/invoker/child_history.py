# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""History recovery and storage decisions shared by child kernel callers."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.history_markers import copy_reminder_record
from chrys.foundation.models.turns import is_human_user_message, sub_agent_notice
from chrys.foundation.trajectory.metadata import read_analytics_item_id
from chrys.kernel import Message, resolve_storage_mode_and_handles
from chrys.service.session.history import SessionHistoryManager, stamp_history_item_ids

if TYPE_CHECKING:
    from chrys.kernel import AgentSession, Content, LoopRecorder
    from chrys.kernel.client import BaseChatClient


def service_storage_side(client: BaseChatClient, options: Mapping[str, Any] | None) -> bool:
    """Resolve the client's storage policy without retaining provider handles."""
    return resolve_storage_mode_and_handles(
        options,
        stores_by_default=client.STORES_BY_DEFAULT,
        force_stateless=client.FORCES_STATELESS,
    ).service_side


def active_input_message(active_input: Sequence[Any]) -> Message | None:
    """Return the single input message that can anchor recovered loop work."""
    if len(active_input) != 1:
        return None
    item = active_input[0]
    if isinstance(item, Message):
        return item
    if isinstance(item, str):
        return Message("user", [item])
    return None


def anchor_index(messages: Sequence[Any], anchor_item_id: str | None) -> int | None:
    """Locate the opening user message of an activation by its analytics item id.

    Compaction may fold earlier turns and shift integer indices, so callers
    retaining multi-turn history anchor the current activation by occurrence id.
    """
    if not anchor_item_id:
        return None
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if message.role == "user" and read_analytics_item_id(message.additional_properties) == anchor_item_id:
            return index
    return None


def _locate_pass_insert(
    messages: Sequence[Any],
    *,
    pass_start_index: int,
    activation_anchor_id: str | None = None,
    pass_anchor_offset: int | None = None,
) -> tuple[int | None, int]:
    """Locate ``(anchor_pos, insert_index)`` using the shared relative-offset rule.

    When *activation_anchor_id* and *pass_anchor_offset* are provided, locate the
    current activation's opening user message and add the offset captured when the
    pass began so earlier-turn folding (left shift) or Phase-1 summary insertion
    (right shift) never inserts new tool calls before retained tool results.
    """
    if activation_anchor_id is not None:
        found = anchor_index(messages, activation_anchor_id)
        if found is not None:
            target = (found + pass_anchor_offset) if pass_anchor_offset is not None else pass_start_index
            return found, max(found + 1, min(target, len(messages)))
    return None, max(0, min(pass_start_index, len(messages)))


def resolve_pass_insert_index(
    messages: Sequence[Any],
    *,
    pass_start_index: int,
    activation_anchor_id: str | None = None,
    pass_anchor_offset: int | None = None,
) -> int:
    """Resolve where in-flight loop messages merge even after earlier turns shift the anchor."""
    return _locate_pass_insert(
        messages,
        pass_start_index=pass_start_index,
        activation_anchor_id=activation_anchor_id,
        pass_anchor_offset=pass_anchor_offset,
    )[1]


class ChildHistory:
    """Read the session's current state each time, including after retry rollback."""

    def __init__(self, session: AgentSession, recorder: LoopRecorder) -> None:
        self.session = session
        self.recorder = recorder

    def state(self) -> dict[str, Any]:
        state = self.session.state.setdefault("chrys_history", {})
        if not isinstance(state, dict):
            state = {}
            self.session.state["chrys_history"] = state
        return state

    def messages(self) -> list[Any]:
        state = self.state()
        messages = state.setdefault("messages", [])
        if not isinstance(messages, list):
            messages = []
            state["messages"] = messages
        return messages

    def capture_pass_position(self, *, activation_anchor_id: str | None = None) -> tuple[int, int | None]:
        """Capture ``(pass_start_index, pass_anchor_offset)`` before a pass begins."""
        messages = self.messages()
        pass_start_index = len(messages)
        if activation_anchor_id is None:
            return pass_start_index, None
        found = anchor_index(messages, activation_anchor_id)
        return pass_start_index, (pass_start_index - found) if found is not None else 1

    def activation_messages(
        self,
        *,
        activation_anchor_id: str | None = None,
        pass_start_index: int = 0,
    ) -> list[Any]:
        """Return messages from the current activation's anchor (or *pass_start_index* if absent)."""
        messages = self.messages()
        found = anchor_index(messages, activation_anchor_id) if activation_anchor_id is not None else None
        start = found if found is not None else pass_start_index
        return messages[start:]

    def archive_state(
        self,
        active_input: Sequence[Any],
        pass_start_index: int,
        *,
        activation_anchor_id: str | None = None,
        pass_anchor_offset: int | None = None,
    ) -> dict[str, Any]:
        """Build a detached history state for archiving without mutating the live model history.

        When *activation_anchor_id* is set, only messages at or after that
        activation's opening user message are sliced into the returned state,
        using the same anchor-relative merge index as :meth:`repair_after_failure`.
        """
        input_message = active_input_message(active_input)
        if activation_anchor_id is not None:
            full_messages = self.messages()
            found, full_insert = _locate_pass_insert(
                full_messages,
                pass_start_index=pass_start_index,
                activation_anchor_id=activation_anchor_id,
                pass_anchor_offset=pass_anchor_offset,
            )
            if found is not None:
                sliced_messages = list(full_messages[found:])
                insert_index = max(1, min(full_insert - found, len(sliced_messages)))
            else:
                sliced_messages = [input_message] if input_message is not None else []
                insert_index = len(sliced_messages)
            state: dict[str, Any] = {"messages": sliced_messages}
        else:
            state = dict(self.state())
            state["messages"] = list(state.get("messages", []))
            if not state["messages"] and input_message is not None:
                state["messages"].append(input_message)
            insert_index = pass_start_index
        manager = SessionHistoryManager()
        manager.bind(state)
        manager.merge_loop_messages(self.recorder, insert_index=insert_index)
        stamp_history_item_ids(state)
        return state

    def repair_after_failure(
        self,
        active_input: Sequence[Any],
        pass_start_index: int,
        partial_answer: Sequence[Content] = (),
        *,
        activation_anchor_id: str | None = None,
        pass_anchor_offset: int | None = None,
    ) -> None:
        """Keep local work, the answer the pass showed and the input of a pending response."""
        messages = self.messages()
        polling = self.session.response_continuation is not None
        has_work = bool(self.recorder.loop_messages) or any((content.text or "").strip() for content in partial_answer)
        found, effective_insert_index = _locate_pass_insert(
            messages,
            pass_start_index=pass_start_index,
            activation_anchor_id=activation_anchor_id,
            pass_anchor_offset=pass_anchor_offset,
        )
        # Kept work or a kept answer needs the prompt it answers in front of it.
        if has_work or polling:
            input_message = active_input_message(active_input)
            if activation_anchor_id is not None:
                if found is None:
                    if input_message is not None:
                        messages.append(input_message)
                    effective_insert_index = len(messages)
            else:
                if input_message is not None and not messages:
                    messages.append(input_message)
                effective_insert_index = pass_start_index
        manager = SessionHistoryManager()
        state = self.state()
        stamp_history_item_ids(state)
        manager.bind(state)
        manager.merge_loop_messages(self.recorder, insert_index=effective_insert_index)
        manager.trim_to_last_complete_tool_results()
        manager.keep_partial_answer(partial_answer)
        if not polling:
            self.session.service_session_id = None

    def retry_input(
        self,
        seed: Callable[[], list[Any]],
        *,
        activation_anchor_id: str | None = None,
    ) -> tuple[list[Any], tuple[str, ...]]:
        """Continue completed work, otherwise replay the seed without duplicating its anchor.

        Synthetic continuation nudges cannot become the user anchor for this decision. An answer
        the failed pass left at the end is asked for again, as a bare Continue of a turn does: the
        segment ids it was shown in come back beside the input, for its views to withdraw.

        When *activation_anchor_id* is set (multi-turn child histories), only messages at or after
        that activation's opening user message belong to the retry: a first-request failure that
        never landed this activation's prompt leaves earlier turns untouched and replays *seed*.
        """
        if activation_anchor_id is not None:
            messages = self.messages()
            if anchor_index(messages, activation_anchor_id) is None:
                return seed(), ()
        manager = SessionHistoryManager()
        manager.bind(self.state())
        if self.session.response_continuation is not None:
            return [], manager.remove_trailing_answer()
        withdrawn = manager.prepare_local_resume()
        return self._retry_messages(seed, activation_anchor_id=activation_anchor_id), withdrawn

    def _retry_messages(
        self,
        seed: Callable[[], list[Any]],
        *,
        activation_anchor_id: str | None = None,
    ) -> list[Any]:
        messages = self.messages()
        if activation_anchor_id is not None:
            user_idx = anchor_index(messages, activation_anchor_id)
            if user_idx is None:
                return seed()
        else:
            user_idx = -1
            for i in range(len(messages) - 1, -1, -1):
                if is_human_user_message(messages[i]):
                    user_idx = i
                    break
            if user_idx < 0:
                return seed()
        if any(
            message.role in ("assistant", "tool") or sub_agent_notice(message) == "report"
            for message in messages[user_idx + 1 :]
        ):
            return []
        anchor = messages.pop(user_idx)
        seeded = seed()
        # The seed rebuilds the anchor it replaces: it carries the reminders
        # the anchor was sent with, so the replay re-renders them unchanged.
        if len(seeded) == 1 and isinstance(seeded[0], Message):
            copy_reminder_record(anchor.additional_properties, seeded[0].additional_properties)
        return seeded
