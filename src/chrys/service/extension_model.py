# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Bounded, text-only inference for extensions on the conversation's model transport."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable, Generator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any

from chrys.extensions import ModelCompletion, ModelError, ModelInfo, ModelMessage, ModelUsage, ToolContext
from chrys.foundation.errors import ProviderResponseError
from chrys.foundation.models.execution_validity import current_execution_validity
from chrys.foundation.models.invocations import current_invocation_origin
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.kernel import Message
from chrys.kernel.client import OUTPUT_CAP_OPTION_ALIASES, CallUsage
from chrys.kernel.compaction import messages_contain_tool_calls
from chrys.service.profiles.models.options import (
    AUTO_INTERLEAVED_THINKING_OPTION,
    PROMPT_CACHE_KEY_OPTION,
    STREAM_REQUIRES_FINISH_REASON_OPTION,
    THINKING_BLOCK_BINDING_OPTION,
    output_cap_option_value,
    responses_include_opted_out,
)
from chrys.service.profiles.models.schema import uses_responses_wire_dialect

if TYPE_CHECKING:
    from chrys.kernel import BaseChatClient
    from chrys.service.profiles.models.schema import ModelProfile

logger = logging.getLogger(__name__)
_MAX_CALLS = 8
_MAX_TOKENS = 65536
_MAX_SECONDS = 30
_TOKENIZER = MixedLanguageTokenizer()


# Use a positive list in both layers. Provider options can introduce hosted
# tools, stored conversations, containers and instructions independently.
_GENERATION = frozenset(
    {
        "model",
        PROMPT_CACHE_KEY_OPTION,
        "temperature",
        "top_p",
        "top_k",
        "seed",
        "frequency_penalty",
        "presence_penalty",
        "reasoning",
        "reasoning_effort",
        "thinking",
        "enable_thinking",
        "service_tier",
    }
)


def _transport_options(profile: ModelProfile, options: Mapping[str, Any]) -> dict[str, Any]:
    """Keep only the active dialect's compatibility controls, never extra output requests."""
    transport = {"extra_headers": options["extra_headers"]} if "extra_headers" in options else {}
    if uses_responses_wire_dialect(profile):
        if responses_include_opted_out(options):
            transport["include"] = []
    elif profile.provider == "anthropic":
        for key in (THINKING_BLOCK_BINDING_OPTION, AUTO_INTERLEAVED_THINKING_OPTION):
            if key in options:
                transport[key] = options[key]
    elif STREAM_REQUIRES_FINISH_REASON_OPTION in options:
        transport[STREAM_REQUIRES_FINISH_REASON_OPTION] = options[STREAM_REQUIRES_FINISH_REASON_OPTION]
    return transport


def _generation_options(options: Mapping[str, Any], cap: int) -> dict[str, Any]:
    body = {key: value for key, value in options.items() if key in _GENERATION}
    thinking = body.get("thinking")
    if isinstance(thinking, Mapping) and "budget_tokens" in thinking:
        budget = thinking["budget_tokens"]
        if type(budget) is not int or not 0 < budget < cap:
            del body["thinking"]
    return body


def _valid() -> None:
    validity = current_execution_validity.get()
    if validity is not None and not validity.is_valid:
        raise ModelError("This invocation has ended.")


@dataclass(slots=True)
class _Budget:
    invocation: str
    calls: int = 0
    tokens: int = 0


class ExtensionModels:
    """All callbacks in one live invocation share admission, including retries."""

    def __init__(
        self,
        client: BaseChatClient,
        profile: ModelProfile,
        options: Mapping[str, Any] | None,
        report: Callable[[Mapping[str, Any]], None] | None,
    ) -> None:
        self.client = client
        self.stream = profile.stream
        self.report = report
        self.options = options or {}
        self._transport = _transport_options(profile, self.options)
        limits = [4096, profile.max_output_tokens]
        limits.extend(
            limit for alias in OUTPUT_CAP_OPTION_ALIASES if (limit := output_cap_option_value(self.options, alias))
        )
        nested = self.options.get("extra_body")
        override = nested.get("model") if isinstance(nested, Mapping) else None
        model = override or self.options.get("model") or profile.model_id
        self.info = ModelInfo(profile.provider, model, profile.max_context_tokens, min(limits))
        self.slots = asyncio.Semaphore(2)
        self.budget = _Budget("")

    def request_options(self, cap: int) -> dict[str, Any]:
        options = _generation_options(self.options, cap) | self._transport
        extra = self.options.get("extra_body")
        if isinstance(extra, Mapping) and (body := _generation_options(extra, cap)):
            options["extra_body"] = body
        if self.client.STORES_BY_DEFAULT or "store" in self.options:
            options["store"] = False
        options["max_tokens"] = cap
        return options

    def bind(self, invocation: str, extension: str, source: str) -> _ModelCall:
        if self.budget.invocation != invocation:
            self.budget = _Budget(invocation)
        return _ModelCall(self, extension, source)

    def record(self, usage: Mapping[str, Any] | None, extension: str, source: str) -> ModelUsage | None:
        if not usage:
            return None
        inputs = int(usage.get("input_token_count") or 0)
        outputs = int(usage.get("output_token_count") or 0)
        total = int(usage.get("total_token_count") or inputs + outputs)
        if self.report:
            try:
                self.report(dict(usage, total_token_count=total, extension_id=extension, extension_source=source))
            except Exception:
                logger.warning("Could not report extension model usage", exc_info=True)
        return ModelUsage(inputs, outputs, total)


class _ModelCall:
    def __init__(self, host: ExtensionModels, extension: str, source: str) -> None:
        self.info = host.info
        self._host: ExtensionModels | None = host
        self._task = asyncio.current_task()
        self._extension = extension
        self._source = source

    def release(self) -> None:
        self._host = None
        self._task = None

    async def complete(
        self, messages: Sequence[ModelMessage], *, max_output_tokens: int = 1024, timeout: float = 15
    ) -> ModelCompletion:
        host = self._host
        if host is None or self._task is not asyncio.current_task():
            raise ModelError("Use the model directly inside its owning callback.")
        _valid()
        if type(max_output_tokens) is not int or max_output_tokens <= 0:
            raise ModelError("Expected a positive output token limit.")
        if type(timeout) not in (float, int) or not 0 < timeout <= _MAX_SECONDS:
            raise ModelError("Timeout must be positive and at most 30 seconds.")
        if not isinstance(messages, Sequence) or not 1 <= len(messages) <= 128:
            raise ModelError("Expected 1 to 128 messages.")
        cap = min(max_output_tokens, host.info.max_output_tokens)
        request = []
        cost = cap
        for item in messages:
            if (
                not isinstance(item, ModelMessage)
                or item.role not in ("user", "assistant")
                or not isinstance(item.text, str)
                or not item.text.strip()
            ):
                raise ModelError("Expected non-empty user or assistant text.")
            cost += 6 + _TOKENIZER.count_tokens(item.text)
            if cost > min(host.info.max_context_tokens, _MAX_TOKENS):
                raise ModelError("Auxiliary request exceeds the token limit.")
            request.append(Message(item.role, [item.text]))
        budget = host.budget
        reported = CallUsage()

        try:
            async with asyncio.timeout(timeout), host.slots:
                _valid()
                if budget.calls >= _MAX_CALLS or budget.tokens + cost > _MAX_TOKENS:
                    raise ModelError("Auxiliary request budget exhausted.")
                budget.calls += 1
                budget.tokens += cost
                options = host.request_options(cap)
                response = await host.client.auxiliary_response(
                    request, options=options, stream=host.stream, usage=reported
                )
                reported.capture(response.usage_details)
        except ProviderResponseError as exc:
            reported.capture(exc.usage_details)
            raise ModelError("Invalid auxiliary model response.") from None
        except TimeoutError:
            raise ModelError("Auxiliary request timed out.") from None
        except ModelError:
            raise
        except Exception:
            raise ModelError("Auxiliary model request failed.") from None
        finally:
            usage = host.record(reported.details, self._extension, self._source)
        _valid()
        if messages_contain_tool_calls(response.messages) or not response.raw_text.strip():
            raise ModelError("Expected a text-only response.")
        return ModelCompletion(response.raw_text, usage, response.finish_reason == "length")


@contextmanager
def model_context[T: ToolContext](ctx: T, extension: str, source: str) -> Generator[T]:
    from chrys.service.extension_runtime import current_extension_scope

    scope = current_extension_scope.get()
    origin = current_invocation_origin.get()
    if not ctx._uses_model or scope is None or scope.models is None or origin is None or origin.kind == "side_question":
        yield ctx
        return
    model = scope.models.bind(origin.invocation_id, extension, f"{origin.kind}.{source}")
    try:
        yield replace(ctx, model=model)
    finally:
        model.release()
