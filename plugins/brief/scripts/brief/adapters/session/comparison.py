"""Compare hook inputs to final tool events without retaining a second copy of their content."""

from __future__ import annotations

import hashlib
import json
import logging
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

    from chrys.extensions import ObservedResult, ToolCall, ToolResult

    from .storage import Artifacts

logger = logging.getLogger(__name__)


def _digest(text: str) -> bytes:
    return hashlib.sha256(text.encode("utf-8", errors="surrogatepass")).digest()


def _arguments(value: object) -> bytes:
    return _digest(json.dumps(value, sort_keys=True, separators=(",", ":")))


def _decoded(value: str | None) -> dict | None:
    if value is None:
        return None
    with suppress(ValueError, RecursionError):
        obj = json.loads(value)
        return obj if isinstance(obj, dict) else None
    return None


@dataclass(frozen=True, slots=True)
class HookSnapshot:
    fields: dict
    arguments: bytes
    text: bytes
    duration_ms: int

    def original(self, final: str) -> str | None:
        # Only recover the verified prefix, never an appended Brief or hook note.
        prefix = final[: self.fields["hook_chars"]]
        return prefix if _digest(prefix) == self.text else None


@dataclass(frozen=True, slots=True)
class MatchedResult:
    hook: HookSnapshot
    arguments: dict | None
    original: str | None


class ResultComparison:
    """The kernel runs each call in its own task and delivers its result in a copy of that context.

    Hook IDs, provider IDs and execution IDs belong to different namespaces.
    If the task context is missing, report unmatched observations rather than
    pairing by tool name, provider ID, timing or the order of concurrent calls.
    """

    def __init__(self, directory: Path, artifacts: Artifacts) -> None:
        self.path = directory / "tool-result-comparison.jsonl"
        self._artifacts = artifacts
        self._slot: ContextVar[object | None] = ContextVar("brief_hook_slot", default=None)
        self._pending: dict[object, HookSnapshot] = {}
        self._seen: set[str] = set()

    def remember(
        self, invocation: str, call: ToolCall, result: ToolResult, disposition: str, exit_code: int | None
    ) -> None:
        slot = object()
        self._pending[slot] = HookSnapshot(
            {
                "invocation_id": invocation,
                "name": call.name,
                "kind": call.kind,
                "hook_call_id": call.call_id,
                "hook_disposition": disposition,
                "hook_status": "rejected" if result.rejected else "failed" if result.failed else "success",
                "hook_exit_code": exit_code,
                "hook_chars": len(result.text),
            },
            _arguments(call.arguments),
            _digest(result.text),
            result.duration_ms,
        )
        self._slot.set(slot)

    def observe(self, event: ObservedResult) -> MatchedResult | None:
        if event.event_id in self._seen:
            return None
        self._seen.add(event.event_id)
        call = event.call
        invocation = event.context.invocation_id
        slot = self._slot.get()
        old = self._pending.get(slot) if slot is not None and not call.hosted else None
        executed = _decoded(event.executed_arguments)
        proposed = _decoded(call.arguments)
        executed_digest = _arguments(executed) if executed is not None else None
        row = {
            "invocation_id": invocation,
            "name": call.name,
            "event_id": event.event_id,
            "execution_id": call.execution_id,
            "hosted": call.hosted,
            "status": event.status,
            "truncated": event.truncated,
            "withheld": event.withheld,
            "exit_code": event.exit_code,
            "final_chars": len(event.text),
            "executed_arguments_seen": executed is not None,
            "proposal_changed": _arguments(proposed) != executed_digest
            if proposed is not None and executed is not None
            else None,
        }
        if old is None or old.fields["invocation_id"] != invocation or old.fields["name"] != call.name:
            self._write("observer_only", row)
            return None
        del self._pending[slot]
        differences = []
        if old.fields["hook_status"] != event.status:
            differences.append("status")
        if old.fields["hook_exit_code"] != event.exit_code:
            differences.append("exit_code")
        if executed is None:
            if event.status != "rejected":
                differences.append("execution_unconfirmed")
        elif old.arguments != executed_digest:
            differences.append("arguments")
        if old.text != _digest(event.text):
            differences.append("text")
        if event.truncated:
            differences.append("truncated")
        if event.withheld:
            differences.append("withheld")
        self._write("different" if differences else "equal", old.fields | row | {"differences": differences})

        return MatchedResult(old, executed if old.arguments == executed_digest else None, old.original(event.text))

    def flush(self) -> None:
        self._seen.clear()
        pending, self._pending = self._pending, {}
        for old in pending.values():
            self._write("hook_only", old.fields)

    def _write(self, outcome: str, fields: dict) -> None:
        try:
            self._artifacts.append_text(self.path, json.dumps({"comparison": outcome, **fields}) + "\n")
        except Exception as exc:  # noqa: BLE001 - Diagnostics must never prevent turn finalization.
            logger.warning("Brief result comparison unavailable (%s)", type(exc).__name__)
