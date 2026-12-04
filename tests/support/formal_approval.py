# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Approval judge requests through the real client factory and mocked HTTP."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Collection, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from unittest.mock import create_autospec

import httpx
import pytest

from chrys.foundation.models.approval_evidence import (
    ApprovalEvidence,
    EvidenceMessage,
    EvidencePart,
    RequestEvidenceSnapshot,
)
from chrys.service.approval.judge import ApprovalJudge, JudgeVerdict
from chrys.service.approval.predicate import load_default_asset
from chrys.service.approval.review_types import ApprovalJudgeInput, ApprovalReviewRequest
from chrys.service.llm import clients
from chrys.service.profiles.models.schema import ModelProfile
from tests.support.gc_isolation import earlier_tests_heap_frozen


def predicate_values() -> dict[str, bool]:
    return dict.fromkeys((principle.id for principle in load_default_asset().principles), False)


def structured_response(matches: Mapping[str, object] | None = None, *, authorized: Collection[str] = ()) -> str:
    """Build a response with false defaults and optional match and consent overrides."""
    matches = matches or {}
    fields = {
        principle.id: {"matches": matches.get(principle.id, False)}
        | ({"consent_bar_met": principle.id in authorized} if principle.consent_bar else {})
        for principle in load_default_asset().principles
    }
    return json.dumps({"predicates": fields})


@asynccontextmanager
async def judge_client(
    monkeypatch: pytest.MonkeyPatch,
    replies: list[str | httpx.Response],
    auto_review: str = "formal",
    timeout: float = 5,
) -> AsyncIterator[tuple[ApprovalJudge, list[httpx.Request]]]:
    """Build a warmed OpenAI Chat Completions judge over mocked HTTP."""
    calls: list[httpx.Request] = []
    http_clients: list[httpx.AsyncClient] = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        reply = replies.pop(0)
        if isinstance(reply, httpx.Response):
            return reply
        return httpx.Response(
            200,
            json={
                "id": "test",
                "object": "chat.completion",
                "created": 1,
                "model": "test",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5},
            },
        )

    def build_http(profile, timeout, *, raw_http_log_path=None, session_id=None, auth=None):
        http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
        http_clients.append(http)
        return http

    monkeypatch.setattr(
        clients,
        "_build_profile_http_client",
        create_autospec(clients._build_profile_http_client, side_effect=build_http),
    )
    judge = ApprovalJudge(
        ModelProfile(
            id="core-test",
            name="Core test",
            provider="openai",
            api_style="chat_completions",
            model_id="test",
            base_url="https://provider.test/v1",
            api_key="synthetic-key",
            stream=False,
            http_max_retries=0,
            http_read_timeout=timeout,
        ),
        auto_review=auto_review,
    )
    try:
        # These scenarios budget review work, not SDK cold-start imports. The
        # resource tree is lazy even after the client factory has returned;
        # materialize it without sending a request or consuming a scripted reply.
        client = await judge._get_client()
        sdk = client.inner.inner.sdk_client
        await asyncio.to_thread(lambda: sdk.chat.completions.with_raw_response)
        # Nor a full collection walking what earlier tests in this worker left alive.
        with earlier_tests_heap_frozen():
            yield judge, calls
    finally:
        await judge.aclose()
        assert all(client.is_closed for client in http_clients)


def approval_request(
    user_message: str = "Inspect source",
    tool_name: str = "read_file",
    tool_kind: str = "filesystem.read",
    args: dict[str, Any] | None = None,
    workspace_roots: list[str] | None = None,
    *,
    request_id: str = "",
    log_dir: Path | None = None,
    user_messages: list[str] | None = None,
    evidence: ApprovalEvidence | None = None,
) -> ApprovalReviewRequest:
    """Build a request with independently replaceable Direct and Formal context."""
    if evidence is None:
        messages = tuple(
            EvidenceMessage(
                str(index),
                "user",
                "human_user",
                (EvidencePart(str(index), "text", "human_user", text=text),),
            )
            for index, text in enumerate([user_message] if user_messages is None else user_messages)
            if text.strip()
        )
        evidence = ApprovalEvidence(
            request_snapshot=RequestEvidenceSnapshot("model-request", messages), completeness="complete"
        )
    return ApprovalReviewRequest(
        judge_input=ApprovalJudgeInput(
            tool_name=tool_name,
            tool_kind=tool_kind,
            args={"path": "main.py"} if args is None else args,
            user_message=user_message,
            user_messages=[user_message] if user_messages is None else user_messages,
            workspace_roots=["/workspace"] if workspace_roots is None else workspace_roots,
        ),
        evidence=evidence,
        request_id=request_id,
        log_dir=log_dir,
    )


async def evaluate_judge(judge: ApprovalJudge) -> JudgeVerdict:
    return await judge.evaluate_request(approval_request())
