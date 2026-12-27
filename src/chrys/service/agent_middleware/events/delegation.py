# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bind a model-facing delegation to one approval target and one child result."""

from __future__ import annotations

import logging
from copy import copy
from dataclasses import dataclass
from time import monotonic
from typing import TYPE_CHECKING, Any

from chrys.foundation.models.approval_evidence import TOOL_HOOK_EVIDENCE_KEY
from chrys.foundation.tool_call_context import get_tool_context, set_tool_context
from chrys.foundation.tool_kinds import KIND_SUB_AGENT
from chrys.kernel import FunctionTool
from chrys.kernel.middleware import FunctionInvocationContext
from chrys.service.agent_middleware._metadata_keys import _BEFORE_TOOL_CONTEXT_KEY
from chrys.service.agent_middleware.events.hook_dispatch import (
    AfterToolCall,
    before_tool_context,
    fire_after_tool_hooks,
    get_call_id,
    get_provider_call_id,
    set_call_id,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from chrys.foundation.models.invocations import InvocationOrigin
    from chrys.service.agent_middleware.events.extension_hooks import ExtensionToolHooks
    from chrys.service.hooks.manager import HookManager


logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class ResultReview:
    manager: HookManager | None
    extensions: ExtensionToolHooks | None
    session_id: str | None
    profile_name: str
    workspace_cwd: str


class DelegationTool(FunctionTool):
    """The shared tool stays immutable. Only the per-call copy sees this target."""

    resolve: Callable[[str | None, str | None], FunctionTool | None]
    requested_prompt: str | None = None
    target: FunctionTool | None = None
    identity: tuple[str, str | None, str | None]
    review: ResultReview | None = None

    def bind_call(self, args: Mapping[str, Any]) -> DelegationTool:
        bound = copy(self)
        action, profile, run_id = args["action"], args.get("profile"), args.get("run_id")
        bound.identity = action, profile, run_id
        if action == "start":
            bound.requested_prompt = args.get("prompt")
            bound.target = self.resolve(profile, run_id)
            if bound.target is not None and (static := get_tool_context(bound.target)):
                set_tool_context(bound, static)
        return bound

    def matches(self, args: Mapping[str, Any]) -> bool:
        if self.input_model is not None:
            try:
                self.input_model.model_validate(args)
            except ValueError:
                return False
        return self.identity == (args.get("action"), args.get("profile"), args.get("run_id"))

    @property
    def alias(self) -> str:
        return self.target.name if self.target is not None else self.name

    def result_context(self, context: FunctionInvocationContext, args: dict[str, Any]) -> FunctionInvocationContext:
        # A child may outlive the original invocation. Never share its metadata or session.
        result = FunctionInvocationContext(
            function=self,
            arguments=args,
            metadata={"call_id": get_provider_call_id(context), _BEFORE_TOOL_CONTEXT_KEY: before_tool_context(context)},
        )
        set_call_id(result, get_call_id(context))
        return result


@dataclass(slots=True)
class ChildResult:
    context: FunctionInvocationContext
    args: dict[str, Any]
    started: float
    review: ResultReview
    card_text: str = ""
    reusable: bool = False

    @classmethod
    def accepted(cls, tool: DelegationTool, context: FunctionInvocationContext, args: dict[str, Any]) -> ChildResult:
        if tool.review is None:
            raise RuntimeError("Delegation requires a host result reviewer.")
        return cls(tool.result_context(context, args), args, monotonic(), tool.review)

    async def finish(self, origin: InvocationOrigin, alias: str, text: str, operation_id: str | None) -> str:
        try:
            self.context.result = text
            self.card_text, model_text, _ = await fire_after_tool_hooks(
                call=AfterToolCall(
                    tool_name=alias,
                    kind=KIND_SUB_AGENT,
                    call_id=get_call_id(self.context),
                    args=self.args,
                    result_text=text,
                    duration_ms=int((monotonic() - self.started) * 1000),
                    errored=False,
                    rejected=False,
                    terminated=False,
                    raised_text=None,
                    raised_error_kind=None,
                    target_operation_id=operation_id,
                    origin=origin,
                ),
                context=self.context,
                manager=self.review.manager,
                extension_hooks=self.review.extensions,
                session_id=self.review.session_id,
                profile_name=self.review.profile_name,
                workspace_cwd=self.review.workspace_cwd,
                failed=False,
                rejection_source="",
                deferred_spills=[],
                metadata={},
            )
        except Exception as exc:
            logger.warning("Subagent result review failed: %s", type(exc).__name__)
            self.card_text = "[Result withheld because review failed.]"
            return self.card_text
        evidence = self.context.metadata.get(TOOL_HOOK_EVIDENCE_KEY, {})
        self.reusable = "extension_override" not in evidence and "hook_override" not in evidence
        return model_text
