# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Expose the ACP draft cursor fields until the pinned Python SDK has them."""

from __future__ import annotations

from typing import Any

from acp import schema as acp_schema
from acp.agent.connection import AgentSideConnection
from acp.interfaces import Agent
from acp.router import MessageRouter
from pydantic import BaseModel, Field, StrictStr


class CursorClientCapabilities(acp_schema.ClientCapabilities):
    session: dict[str, Any] | None = None


class CursorInitializeRequest(BaseModel):
    field_meta: dict[str, Any] | None = Field(None, alias="_meta")
    protocol_version: int = Field(alias="protocolVersion")
    client_capabilities: CursorClientCapabilities | None = Field(None, alias="clientCapabilities")
    client_info: acp_schema.Implementation | None = Field(None, alias="clientInfo")


class CursorForkRequest(acp_schema.ForkSessionRequest):
    cursor_id: StrictStr | None = Field(None, alias="cursorId", min_length=1)


def configure_fork_wire(connection: AgentSideConnection, agent: Agent) -> None:
    if not isinstance(connection, AgentSideConnection):
        return
    router = connection._conn._handler
    if not isinstance(router, MessageRouter):
        raise TypeError("ACP SDK connection does not expose its request router")
    router.route_request("initialize", CursorInitializeRequest, agent, "initialize")
    router.route_request("session/fork", CursorForkRequest, agent, "fork_session", unstable=True)


async def send_fork_cursor(connection: AgentSideConnection, session_id: str, cursor_id: str, message_id: str) -> None:
    await connection._conn.send_notification(
        "session/update",
        {
            "sessionId": session_id,
            "update": {
                "sessionUpdate": "cursor_update",
                "cursorId": cursor_id,
                "anchor": {"type": "agent_message", "messageId": message_id, "position": "after"},
                "capabilities": {"fork": {}},
            },
        },
    )
