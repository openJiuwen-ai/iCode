"""Session-owned Brief tools; no main-turn wrapping, edit gate or extra pass."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Any
from weakref import WeakValueDictionary

from chrys.extensions import ToolContext, ToolError
from chrys.foundation.models.invocations import InvocationOrigin
from chrys.orchestration.invoker.origin import current_invocation_origin

from ...implementation.evidence.models import MAX_EVIDENCE_DISPLAY_RECORDS
from ...implementation.gate.controller import STATE as STATE
from ...implementation.gate.controller import BriefGate, GateError
from ...implementation.provenance import dump
from ..context import capture_user_input, lookup_refs
from ..hooks.delivery import BriefDeliveryMiddleware
from ..model import SelectedModel
from .config import load_brief_options
from .diagnostics import MaintenanceDiagnostics
from .information import InformationInput
from .storage import Artifacts

if TYPE_CHECKING:
    from chrys.kernel import ContextProvider
    from chrys.service.profiles.models.schema import ModelProfile

_SESSIONS: WeakValueDictionary[tuple[Path, str], ToolBrief] = WeakValueDictionary()


def tool_session(context: ToolContext) -> ToolBrief:
    """Resolve the session tool runtime without replacing the host run loop."""
    origin = current_invocation_origin.get()
    if origin is None or origin.kind != "turn" or origin.session_id != context.session_id:
        raise ToolError("Brief tools require the current main session.")
    runtime = context.runtime
    if (
        not isinstance(runtime, ToolBrief)
        or runtime.closed
        or not runtime.attached
        or runtime.session_id != context.session_id
        or runtime.directory != context.session_data_dir
    ):
        raise ToolError("Brief is not attached to this session.")
    return runtime


def command_session(directory: Path | None, session_id: str | None) -> ToolBrief | None:
    """Human-command lookup by the same extension directory and session identity."""
    runtime = _SESSIONS.get((directory, session_id or "")) if directory else None
    return runtime if runtime is not None and not runtime.closed else None


class _Inactive:
    """Non-main invocations never open the parent session directory."""

    async def aclose(self) -> None:
        pass


async def open_runtime(context: ToolContext) -> ToolBrief | _Inactive:
    if context.invocation_type != "turn":
        return _Inactive()
    return ToolBrief(context.cwd, context.session_data_dir, session_id=context.session_id)


class ToolBrief:
    def __init__(self, cwd: Path, directory: Path | None, *, session_id: str | None) -> None:
        if directory is None:
            raise ValueError("Brief requires a persistent session directory")
        self.directory = directory
        self.session_id = session_id or ""
        self.cwd = Path(cwd)
        self.closed = False
        self.attached = False
        self.read_only_invocation: str | None = None
        self.shortcut_result: str | None = None
        self.capture: ContextProvider | None = None
        self._previous: ToolBrief | None = None

    async def attach(
        self,
        profile: ModelProfile,
        report_usage: Callable[[Mapping[str, Any]], None] | None = None,
        *,
        extension_id: str = "brief",
        model_factory: Callable[..., SelectedModel] = SelectedModel,
        delivery_factory: Callable[..., BriefDeliveryMiddleware] = BriefDeliveryMiddleware,
    ) -> None:
        """Bind the build's model once, after the host has activated this runtime."""
        if self.closed:
            raise ToolError("Brief session is closed.")
        if self.attached:
            return
        directory = self.directory
        try:
            headers = json.loads(profile.http_headers or "{}")
        except ValueError:
            headers = {}
        secrets = [profile.api_key, *(headers.values() if isinstance(headers, dict) else ())]
        self.diagnostics = MaintenanceDiagnostics(directory, self._diagnostic_state, secrets)
        self.model = model_factory(profile, report_usage, self.diagnostics)
        try:
            self.artifacts = Artifacts()
            options = load_brief_options()
            delivery_mode = options.pop("delivery_mode")
            self.model.configure_budget(options.pop("turn_budget_calls"), options.pop("turn_budget_tokens"))
            self.gate = BriefGate(
                model=self.model,
                artifacts=self.artifacts,
                directory=directory,
                cwd=self.cwd,
                session_id=self.session_id,
                phase="icode",
                events=self.diagnostics,
                **options,
            )
            self.delivery = delivery_factory(self.gate, current_invocation_origin.get, mode=delivery_mode)
            self.information = InformationInput(
                self.gate, self.artifacts, self.model.profile, extension_id=extension_id
            )
            self.gate.bind()
            # Older shortcuts could save an unprefixed lookup as project input.
            # Filter only exact shortcut expansions, leaving the chat transcript intact.
            saved = self.gate.state().get(STATE)
            if saved and saved.get("user_inputs"):
                saved["user_inputs"] = [row for row in saved["user_inputs"] if lookup_refs(row["text"]) is None]
        except BaseException:
            self.closed = True
            await self.model.aclose()
            raise
        self.attached = True
        # Only the TUI command runs outside an active extension callback.
        key = (self.directory, self.session_id)
        self._previous = _SESSIONS.get(key)
        _SESSIONS[key] = self

    def _diagnostic_state(self):
        session = self.gate.session
        # The checkpoint owns the full ledger. Avoid duplicating it in every diagnostic.
        summary = {}
        if session:
            rows = session.evidence.snapshot()
            snapshot = session.claims.snapshot()
            if len(rows) + len(snapshot.claims) > MAX_EVIDENCE_DISPLAY_RECORDS:
                summary = {
                    "evidence_count": len(rows),
                    "claim_count": len(snapshot.claims),
                    "revision": snapshot.state.revision,
                }
        return {
            "session_id": self.session_id,
            "cwd": str(self.cwd),
            "core": session.contribute_session_state() if session and not summary else None,
            **summary,
            "maintenance": asdict(session.maintenance_status()) if session else None,
        }

    def capture_user_input(self, text: str, origin: InvocationOrigin) -> None:
        """Keep host-supplied original text, once per native user turn (including retries)."""
        capture_user_input(self.information, text, origin)

    async def inspect(self, refs: list[str]) -> str:
        try:
            return await self.gate.inspect(refs)
        except GateError as exc:
            raise ToolError(str(exc)) from exc

    def _require_maintenance(self) -> None:
        if self.model.maintenance_notice:
            raise ToolError(self.model.maintenance_notice)

    async def update_requirements(self) -> dict[str, str]:
        self._require_maintenance()
        try:
            return await self.gate.update_requirements()
        except GateError as exc:
            raise ToolError(str(exc)) from exc

    async def update_brief(self) -> str:
        self._require_maintenance()
        try:
            return dump(await self.gate.update_brief())
        except GateError as exc:
            raise ToolError(str(exc)) from exc

    async def review_brief(self) -> str:
        self._require_maintenance()
        with self.model.explicit_review():
            return dump(await self.gate.review_brief())

    async def aclose(self) -> None:
        if not self.attached:
            self.closed = True
            return
        async with self.gate.lock:
            if self.closed:
                return
            self.closed = True
            self.capture = None
            self.information.comparison.flush()
            self.gate.closed = True
            key = (self.directory, self.session_id)
            if _SESSIONS.get(key) is self:
                if self._previous is not None and not self._previous.closed:
                    _SESSIONS[key] = self._previous
                else:
                    del _SESSIONS[key]
            await self.model.aclose()
