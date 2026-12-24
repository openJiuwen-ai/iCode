# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Shared helpers and fixtures for loop-scoped workflow agent tests."""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from chrys.foundation.config.settings import Settings
from chrys.foundation.config.settings_store import LoadedSettings
from chrys.foundation.events.types import Event, WorkflowNodeRetryRequest, WorkflowNodeStateChanged
from chrys.foundation.models.session_surface import SessionSurface
from chrys.foundation.models.workspace import Workspace
from chrys.kernel import Message
from chrys.orchestration.session_host import ChrysSessionHost
from chrys.orchestration.workflows.runner import WorkflowRunResult
from chrys.service.approval.policy import ApprovalMode
from chrys.service.profiles.agents.schema import AgentProfile
from chrys.service.profiles.models.schema import ModelProfile
from tests.orchestration.workflows._hosting import confirm, make_host, make_workdir, run, write_workflow
from tests.support.waiting import ENGINE_TURN_TIMEOUT


def call_messages(entry: tuple[list[Message], Any]) -> list[Message]:
    """Return the message list recorded for one MockChatClient call."""
    return entry[0]


def user_texts(entry: tuple[list[Message], Any]) -> list[str]:
    """Return user-role message texts recorded for one MockChatClient call."""
    return [message.text for message in call_messages(entry) if message.role == "user"]


def assistant_texts(entry: tuple[list[Message], Any]) -> list[str]:
    """Return assistant-role message texts recorded for one MockChatClient call."""
    return [message.text for message in call_messages(entry) if message.role == "assistant"]


def tool_result_texts(entry: tuple[list[Message], Any]) -> list[str]:
    """Return tool-result texts recorded for one MockChatClient call."""
    texts: list[str] = []
    for message in call_messages(entry):
        if message.role != "tool":
            continue
        if message.text:
            texts.append(message.text)
        for content in message.contents:
            if content.type == "function_result" and content.result is not None:
                texts.append(str(content.result))
    return texts


@asynccontextmanager
async def auto_retry_node(
    host: ChrysSessionHost,
    node_id: str,
    *,
    max_retries: int | None = None,
    request_prefix: str | None = None,
    include_session_id: bool = True,
    on_pause: Callable[[WorkflowNodeStateChanged], Awaitable[None] | None] | None = None,
    on_node_state: Callable[[WorkflowNodeStateChanged], Awaitable[None] | None] | None = None,
) -> AsyncIterator[list[WorkflowNodeStateChanged]]:
    """Automatically publish ``WorkflowNodeRetryRequest`` whenever *node_id* pauses for retry."""
    paused: list[WorkflowNodeStateChanged] = []
    prefix = request_prefix or f"retry-{node_id}"

    async def _on_state(event: WorkflowNodeStateChanged) -> None:
        if event.node_id != node_id:
            return
        if on_node_state is not None:
            maybe = on_node_state(event)
            if inspect.isawaitable(maybe):
                await maybe
        if event.state != "awaiting_retry":
            return
        if max_retries is not None and len(paused) >= max_retries:
            return
        paused.append(event)
        if on_pause is not None:
            maybe_pause = on_pause(event)
            if inspect.isawaitable(maybe_pause):
                await maybe_pause
        kwargs: dict[str, Any] = {
            "run_id": event.run_id,
            "node_id": event.node_id,
            "activation_id": event.activation_id,
            "request_id": f"{prefix}-{len(paused)}",
            "expected_failed_attempt": event.attempt,
        }
        if include_session_id:
            kwargs["session_id"] = event.session_id
        await host.event_bus.publish(WorkflowNodeRetryRequest(**kwargs))

    await host.event_bus.subscribe(WorkflowNodeStateChanged, _on_state)
    try:
        yield paused
    finally:
        await host.event_bus.unsubscribe(WorkflowNodeStateChanged, _on_state)


class LoopWorkflowHarness:
    """Reusable test harness owning a workflow workdir and auto-closing every host opened in a test."""

    def __init__(self, tmp_path: Path) -> None:
        self.tmp_path = tmp_path
        self.project = make_workdir(tmp_path)
        self._hosts: list[ChrysSessionHost] = []

    def write(self, workflow_id: str, source: str | bytes) -> Path:
        payload = source.encode() if isinstance(source, str) else source
        return write_workflow(self.project, workflow_id, payload)

    def open_host(
        self,
        *,
        profiles: Sequence[AgentProfile] = (),
        allow_user_interaction: bool = False,
        session_id: str | None = None,
        stream: bool = False,
        chat_options: str = "",
        workspace: Workspace | None = None,
        loaded_settings: LoadedSettings | None = None,
        settings: Settings | None = None,
        approval_mode: ApprovalMode | None = ApprovalMode.BYPASS,
        surface: SessionSurface | None = None,
        models: Sequence[ModelProfile] = (),
    ) -> ChrysSessionHost:
        host = make_host(
            self.tmp_path,
            project=self.project,
            profiles=profiles,
            allow_user_interaction=allow_user_interaction,
            session_id=session_id,
            stream=stream,
            chat_options=chat_options,
            workspace=workspace,
            loaded_settings=loaded_settings,
            settings=settings,
            approval_mode=approval_mode,
            surface=surface,
            models=models,
        )
        self._hosts.append(host)
        return host

    async def run_workflow(
        self,
        host: ChrysSessionHost,
        workflow_id: str,
        *,
        input_text: str = "go",
        timeout: float = ENGINE_TURN_TIMEOUT,
        include_node_activity: bool = False,
    ) -> tuple[WorkflowRunResult, list[Event]]:
        await confirm(host, workflow_id)
        return await asyncio.wait_for(
            run(host, workflow_id, input_text=input_text, include_node_activity=include_node_activity),
            timeout=timeout,
        )

    def auto_retry(
        self,
        host: ChrysSessionHost,
        node_id: str,
        *,
        max_retries: int | None = None,
        request_prefix: str | None = None,
        include_session_id: bool = True,
        on_pause: Callable[[WorkflowNodeStateChanged], Awaitable[None] | None] | None = None,
        on_node_state: Callable[[WorkflowNodeStateChanged], Awaitable[None] | None] | None = None,
    ) -> Any:
        return auto_retry_node(
            host,
            node_id,
            max_retries=max_retries,
            request_prefix=request_prefix,
            include_session_id=include_session_id,
            on_pause=on_pause,
            on_node_state=on_node_state,
        )

    async def aclose(self) -> None:
        while self._hosts:
            host = self._hosts.pop()
            await host.shutdown()
