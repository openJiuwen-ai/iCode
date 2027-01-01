"""Auxiliary calls, admission and usage reporting for the selected maintenance model."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable, Mapping
from contextvars import ContextVar, Token
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from chrys.extensions import Model, ModelMessage
from chrys.foundation.errors import ErrorKind, ProviderResponseError, classify_error
from chrys.foundation.models.invocations import current_invocation_origin
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer
from chrys.foundation.trajectory.context import side_call_scope
from chrys.kernel import Message
from chrys.service.extension_runtime import current_extension_scope
from chrys.service.llm.clients import create_client
from chrys.service.llm.one_shot import get_final_response
from chrys.service.profiles.models.options import effective_chat_options

from ..implementation.model_calls.policy import ModelCallError
from ..implementation.ports import ModelReply
from ..implementation.provenance import dump
from .session.config import DEFAULT_TURN_CALLS, DEFAULT_TURN_TOKENS
from .session.diagnostics import MaintenanceDiagnostics

if TYPE_CHECKING:
    from chrys.service.profiles.models.schema import ModelProfile


# Retrieval is optional and can fall back to local keywords.
_SEARCH_CALLS = 8
_SEARCH_TOKENS = 65_536
_MIN_RESERVE = 1_024  # smallest structured reply budget in CallSettings
_REQUEST_SHARE = _SEARCH_TOKENS // _SEARCH_CALLS
_TOKENIZER = MixedLanguageTokenizer()
# Retain generation and routing controls only. Neither the top-level request
# nor SDK extra_body may continue, store or act on the main conversation.
_GENERATION = frozenset(
    {
        "model",
        "temperature",
        "top_p",
        "top_k",
        "seed",
        "frequency_penalty",
        "presence_penalty",
        "provider",
        "service_tier",
    }
)
_TRANSPORT = frozenset(
    {
        "extra_headers",
        "stream_requires_finish_reason",
        "thinking_block_binding",
        "auto_interleaved_thinking",
    }
)


@dataclass(slots=True)
class _ProfileBudget:
    """Admission is local to Brief. Completed calls report actual costs to iCode."""

    invocation: str = ""
    max_calls: int = DEFAULT_TURN_CALLS
    max_tokens: int = DEFAULT_TURN_TOKENS
    calls: int = 0
    tokens: int = 0
    search_calls: int = 0
    search_tokens: int = 0

    def reserve(self, tokens: int, *, review: bool = False, search: bool = False) -> None:
        # Only an explicit review (including its prerequisite maintenance) can
        # spend the final fifth of the turn. Retries cannot reset the counters.
        calls_limit = self.max_calls if review else self.max_calls * 4 // 5
        tokens_limit = self.max_tokens if review else self.max_tokens * 4 // 5
        if self.calls >= calls_limit or self.tokens + tokens > tokens_limit:
            raise ModelCallError("budget_exhausted")
        if search:
            if self.search_calls >= _SEARCH_CALLS or self.search_tokens + tokens > _SEARCH_TOKENS:
                raise ModelCallError("budget_exhausted")
            self.search_calls += 1
            self.search_tokens += tokens
        self.calls += 1
        self.tokens += tokens

    def settle(
        self, reserved: int, usage: Mapping[str, Any], *, reply: str | None, cap: int, search: bool = False
    ) -> None:
        actual = usage.get("total_token_count") or (
            (usage.get("input_token_count") or 0) + (usage.get("output_token_count") or 0)
        )
        if type(actual) is int and actual > 0:
            adjustment = actual - reserved
        elif reply is not None:
            # Estimate completed text locally. Do not report an estimate to
            # iCode or release reservations for unmetered failures.
            adjustment = _TOKENIZER.count_tokens(reply) - cap
        else:
            return
        self.tokens += adjustment
        if search:
            self.search_tokens += adjustment


def maintenance_options(profile: ModelProfile, max_output_tokens: int, *, json_mode: bool = True) -> dict[str, Any]:
    """The request options of one maintenance call on *profile*.

    The profile keeps its routing, headers and credentials; its tools and
    reasoning controls are left out. *json_mode* adds zero temperature and
    ``response_format: json_object``, which only OpenAI-compatible endpoints
    take. The Anthropic client reads ``response_format`` as a JSON schema, and
    Anthropic refuses a set temperature beside thinking and a thinking budget
    at or above ``max_tokens``: there none of the three is sent, and the
    instructions alone ask for the JSON object, as on the callback transport.
    """
    options = deepcopy(effective_chat_options(profile) or {})
    # Provider aliases and extra_body are alternative spellings of the same wire limit.
    limits = [profile.max_output_tokens, max_output_tokens]
    for source in (options, options.get("extra_body")):
        if isinstance(source, dict):
            for key in ("max_tokens", "max_completion_tokens", "max_output_tokens"):
                value = source.pop(key, None)
                if type(value) is int and value > 0:
                    limits.append(value)
    body = options.get("extra_body")
    store = "store" in options or (isinstance(body, dict) and "store" in body)
    options = {k: v for k, v in options.items() if k in _GENERATION or k in _TRANSPORT}
    if isinstance(body, dict):
        options["extra_body"] = {k: v for k, v in body.items() if k in _GENERATION}
    if store and profile.provider != "anthropic":
        options["store"] = False
    options["max_tokens"] = min(limits)
    if profile.provider == "anthropic":
        options.pop("temperature", None)
        if "extra_body" in options:
            options["extra_body"].pop("temperature", None)
        return options
    if json_mode:
        options.update(temperature=0, response_format={"type": "json_object"})
    extra = options["extra_body"] = dict(options.get("extra_body") or {})
    if json_mode:
        extra.pop("temperature", None)
    if "openrouter.ai" in profile.base_url:
        extra["reasoning"] = {"enabled": False}
    elif profile.provider == "deepseek-openai":
        extra["thinking"] = {"type": "disabled"}
    return options


_MODE_OPTION = r"(?:temperature|response[_ ]format|json[_ ](?:object|mode))"
_OPTION_REFUSAL = re.compile(
    r"\b(?:unsupported|invalid|unrecognized|unknown|does not support|only (?:the )?default)"
    r"""(?: (?:parameter|value|option|field)(?: for)?)?[:\s'"]+"""
    rf"({_MODE_OPTION})\b|"
    rf"""\b({_MODE_OPTION})\b['"]?(?: is| are)? (?:not supported|unsupported|not allowed|does not support|only supports)\b""",
    re.IGNORECASE,
)


def _refused_mode_option(exc: Exception, options: Mapping[str, Any], plain: Mapping[str, Any]) -> bool:
    """Only retry a provider refusal of an option the fallback would actually change."""
    error = classify_error(exc)
    signal = error.signal
    if error.kind is not ErrorKind.REQUEST_REJECTED or signal is None:
        return False
    # A provider's explicit parameter is more precise than mentions in an error message.
    param = getattr(signal.source, "param", None)
    if param:
        return param in ("temperature", "response_format") and options.get(param) != plain.get(param)
    match = _OPTION_REFUSAL.search(signal.message or "")
    if not match:
        return False
    key = "temperature" if (match[1] or match[2]).casefold() == "temperature" else "response_format"
    return options.get(key) != plain.get(key)


def _unfenced(text: str) -> str:
    """A reply that is one Markdown code block, without the fence: no JSON mode held the model to a bare object."""
    stripped = text.strip()
    if not stripped.startswith("```") or not stripped.endswith("```") or stripped.count("```") != 2:
        return text
    return stripped[3:-3].partition("\n")[2].strip() or text


def _host_limit(title: str, instructions: str, prompt: str) -> int | None:
    """Select the transport before dispatch. A repair stays on the same transport."""
    if title == "BriefRecordSearch":
        cap = 1024  # at most five IDs and short relevance notes
    elif title == "RequirementCheck" and prompt.startswith("INPUT:\n"):
        try:
            payload, end = json.JSONDecoder().raw_decode(prompt, len("INPUT:\n"))
        except ValueError:
            return None
        pairs = payload.get("pairs") if isinstance(payload, dict) else None
        if not isinstance(pairs, list) or not 1 <= len(pairs) <= 2:
            return None
        # An appended repair prompt cannot redirect a failed request to a private client.
        prompt = prompt[:end]
        cap = 4096
    else:
        return None
    cost = _TOKENIZER.count_tokens(instructions + "\n\n" + prompt) + 6 + cap
    return cap if cost <= _REQUEST_SHARE else None


class SelectedModel:
    maintenance_notice = ""

    def __init__(
        self,
        profile: ModelProfile,
        report_usage: Callable[[Mapping[str, Any]], None] | None = None,
        diagnostics: MaintenanceDiagnostics | None = None,
    ) -> None:
        self.diagnostics = diagnostics
        self.profile = deepcopy(profile)
        # The structured retry loop owns retries. Unseen SDK retries could
        # otherwise dispatch more requests than this invocation has reserved.
        self.profile.http_max_retries = 0
        self._budget = _ProfileBudget()
        self._review = ContextVar("brief_explicit_review", default=False)
        self._slots = asyncio.Semaphore(2)
        self.report_usage = report_usage
        self.client = None
        self.closed = False
        self.lock = asyncio.Lock()
        # Cleared once the endpoint refuses the JSON-mode options; later calls then skip them.
        self._json_mode = True
        self._host: ContextVar[Model | None] = ContextVar("brief_callback_model", default=None)

    def configure_budget(self, calls: int, tokens: int) -> None:
        self._budget.max_calls = calls
        self._budget.max_tokens = tokens

    def explicit_review(self) -> Token[bool]:
        return self._review.set(True)

    def bind(self, model: Model | None) -> Token[Model | None]:
        """Caller uses the returned token as a context manager for this callback only."""
        return self._host.set(model)

    async def complete(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        response_schema: Mapping[str, Any],
        max_output_tokens: int,
        timeout_seconds: float,
    ) -> ModelReply:
        if self.closed:
            raise RuntimeError("Brief model is closed")
        instructions = system_prompt + "\nReturn a JSON object matching this schema:\n" + dump(response_schema)
        host = self._host.get()
        if host is not None:
            limit = _host_limit(response_schema.get("title", ""), instructions, user_prompt)
            if limit is not None:
                return await self._host_complete(
                    host,
                    instructions,
                    user_prompt,
                    response_schema,
                    min(limit, max_output_tokens, host.info.max_output_tokens),
                    min(timeout_seconds, 30),
                )
        return await self._profile_complete(
            instructions, user_prompt, response_schema, max_output_tokens, timeout_seconds
        )

    async def _host_complete(
        self,
        host: Model,
        instructions: str,
        prompt: str,
        schema: Mapping[str, Any],
        cap: int,
        timeout: float,
    ) -> ModelReply:
        # The public extension model is text-only. Keep the schema and data in
        # one request, and let Brief validate the result just as on the long path.
        message = ModelMessage("user", instructions + "\n\n" + prompt)
        diagnostics = self.diagnostics
        call_id = None
        if diagnostics is not None:
            call_id = diagnostics.begin(
                transport="ctx.model",
                message_role="user",
                model=host.info.model_id,
                provider=host.info.provider,
                system_prompt=instructions,
                user_prompt=prompt,
                response_schema=dict(schema),
                max_output_tokens=cap,
                timeout_seconds=timeout,
            )
        try:
            result = await host.complete([message], max_output_tokens=cap, timeout=timeout)
        except BaseException as exc:
            if diagnostics is not None and call_id is not None:
                diagnostics.response(call_id, stage="request", error_type=type(exc).__name__)
            raise
        usage = None
        if result.usage:
            usage = {
                "input_token_count": result.usage.input_tokens,
                "output_token_count": result.usage.output_tokens,
                "total_token_count": result.usage.total_tokens,
            }
        if diagnostics is not None and call_id is not None:
            diagnostics.response(
                call_id,
                stage="response",
                text=result.text,
                finish_reason="length" if result.truncated else "stop",
                usage=usage or {},
            )
        if result.truncated:
            raise ModelCallError("truncated")
        if not result.text.strip():
            raise ModelCallError("empty")
        # iCode already attributed this call to the extension and its usage ledger.
        return ModelReply(result.text, usage)

    async def _profile_complete(
        self,
        instructions: str,
        user_prompt: str,
        response_schema: Mapping[str, Any],
        max_output_tokens: int,
        timeout_seconds: float,
    ) -> ModelReply:
        messages = [
            Message("system", [instructions]),
            Message("user", [user_prompt]),
        ]
        input_tokens = sum(_TOKENIZER.count_tokens(message.text) + 6 for message in messages)
        if response_schema.get("title") == "BriefRecordSearch":
            max_output_tokens = min(max_output_tokens, 1024)
        plain = maintenance_options(self.profile, max_output_tokens, json_mode=False)
        options = maintenance_options(self.profile, max_output_tokens, json_mode=self._json_mode)
        remaining = self.profile.max_context_tokens - input_tokens
        if remaining < min(options["max_tokens"], _MIN_RESERVE):
            raise ModelCallError("context_window_exceeded")
        plain["max_tokens"] = options["max_tokens"] = min(remaining, options["max_tokens"])
        cost = input_tokens + options["max_tokens"]
        async with self.lock:
            if self.closed:
                raise RuntimeError("Brief model is closed")
            if self.client is None:
                self.client = await create_client(self.profile)
        # Both attempts share a deadline and a slot. Each dispatch counts.
        async with asyncio.timeout(timeout_seconds), self._slots:
            if self.closed:
                raise RuntimeError("Brief model is closed")
            try:
                response = await self._request(messages, options, response_schema, timeout_seconds, cost)
            except Exception as exc:
                if options == plain or not _refused_mode_option(exc, options, plain):
                    raise
                # The endpoint may refuse the forced temperature or JSON mode (reasoning models
                # take only their default temperature): ask once more with the profile's own options.
                options = plain
                response = await self._request(messages, options, response_schema, timeout_seconds, cost)
        if response.finish_reason == "length":
            limited = (
                options["max_tokens"] < max_output_tokens or options["max_tokens"] >= self.profile.max_output_tokens
            )
            raise ModelCallError("truncated", at_limit=limited)
        if response.finish_reason != "stop" or not response.text:
            raise RuntimeError("Brief maintenance response incomplete")
        if options is plain:
            self._json_mode = False
        text = response.text if "response_format" in options else _unfenced(response.text)
        return ModelReply(text, response.usage_details)

    async def _request(
        self,
        messages: list[Message],
        options: Mapping[str, Any],
        response_schema: Mapping[str, Any],
        timeout_seconds: float,
        cost: int,
    ) -> Any:
        """Charge an attempt before dispatch so parallel requests share the same limit."""
        origin = current_invocation_origin.get()
        invocation = origin.invocation_id if origin else ""
        if self._budget.invocation != invocation:
            self._budget = _ProfileBudget(invocation, self._budget.max_calls, self._budget.max_tokens)
        budget = self._budget
        search = response_schema.get("title") == "BriefRecordSearch"
        budget.reserve(cost, review=self._review.get(), search=search)
        call_id = (
            self.diagnostics.begin(
                transport="selected_profile",
                model=self.profile.model_id,
                provider=self.profile.provider,
                system_prompt=messages[0].text,
                user_prompt=messages[1].text,
                response_schema=dict(response_schema),
                max_output_tokens=options["max_tokens"],
                timeout_seconds=timeout_seconds,
                temperature=options.get("temperature"),
                response_format=options.get("response_format"),
            )
            if self.diagnostics is not None
            else None
        )
        usage = None
        reply = None
        try:
            with side_call_scope("brief_maintenance"):
                response = await get_final_response(self.client, messages, stream=False, options=options)
            usage = response.usage_details
            reply = response.text
        except BaseException as exc:
            if isinstance(exc, ProviderResponseError):
                usage = exc.usage_details
            if call_id is not None:
                self.diagnostics.response(
                    call_id, stage="request", error_type=type(exc).__name__, error_message=str(exc)
                )
            raise
        finally:
            budget.settle(cost, usage or {}, reply=reply, cap=options["max_tokens"], search=search)
            if usage:
                if self.report_usage:
                    self.report_usage(usage)
                else:
                    scope = current_extension_scope.get()
                    if scope is not None and scope.models is not None:
                        scope.models.record(usage, "icode/brief", "turn.brief_maintenance")
        if call_id is not None:
            self.diagnostics.response(
                call_id,
                stage="response",
                text=response.text,
                finish_reason=response.finish_reason,
                usage=dict(response.usage_details or {}),
            )
        return response

    async def aclose(self) -> None:
        async with self.lock:
            self.closed = True
            if self.client is not None:
                await self.client.aclose()
                self.client = None
