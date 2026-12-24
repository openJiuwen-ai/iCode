"""The shared Brief information boundary: origin check and the input audit.

Each extension point converts its own host facts and records them here:
context.capture_user_input, hooks.record_tool_result and
hooks.capture.after_model. Keep the host facts for audit;
forward only understood, executed actions to Brief evidence. A tool result is
not automatically proof of a repository fact.
"""

from __future__ import annotations

import json
import logging
from dataclasses import asdict
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from chrys.extensions import ToolContext, ToolError
from chrys.foundation.models.invocations import InvocationOrigin

from ...implementation.gate.controller import BriefGate

from .comparison import ResultComparison
from .storage import Artifacts

if TYPE_CHECKING:
    from chrys.service.profiles.models.schema import ModelProfile

logger = logging.getLogger(__name__)


class InformationInput:
    """Collect facts without modifying host execution, model options or gate policy."""

    def __init__(
        self, gate: BriefGate, artifacts: Artifacts, profile: ModelProfile, *, extension_id: str = "brief"
    ) -> None:
        self.gate = gate
        self.artifacts = artifacts
        self.path = gate.directory / "adapter-input.jsonl"
        self.extension_id = extension_id
        self.maintenance_invocation: str | None = None
        self.comparison = ResultComparison(gate.directory, artifacts)
        # Deliberately select identity fields; never serialize credentials, headers or options.
        self.model_identity = {
            "profile_id": profile.id,
            "provider": profile.provider,
            "model_id": profile.model_id,
        }

    def check_origin(self, origin: InvocationOrigin | None, context: ToolContext | None = None) -> InvocationOrigin:
        if (
            self.gate.closed
            or origin is None
            or origin.kind != "turn"
            or origin.session_id != self.gate.session_id
            or (context is not None and context.session_id != origin.session_id)
            or (context is not None and context.session_data_dir != self.gate.directory)
        ):
            raise ToolError("Brief information must come from the current main session.")
        return origin

    @staticmethod
    def context_facts(context: ToolContext) -> dict[str, Any]:
        return {
            "cwd": str(context.cwd),
            "workspace_dirs": [str(path) for path in context.workspace_dirs],
            "agent_name": context.agent_name,
            "session_id": context.session_id,
            # Relative to this audit file; stays valid when the session is copied.
            "session_data_dir": ".",
        }

    def record(self, source: str, origin: InvocationOrigin, **facts: Any) -> None:
        record = {
            "version": 1,
            "source": source,
            "observed_at": datetime.now(UTC).isoformat(),
            "origin": asdict(origin),
            **facts,
        }
        try:
            self.artifacts.append_text(self.path, json.dumps(record, ensure_ascii=True) + "\n")
        except Exception as exc:
            # Diagnostic capture must not replace a tool's result or block the task.
            # The checkpoint/evidence store still reports its own failures independently.
            logger.warning("Brief input audit unavailable (%s)", type(exc).__name__)
