"""Owner-only maintenance diagnostics; never part of the solver Brief."""

from __future__ import annotations

import json
import logging
from dataclasses import asdict
from datetime import UTC, datetime
from uuid import uuid4

from ...implementation.events import ClaimsUpdated, MaintenanceFailed
from ...implementation.model_calls.diagnostics import maintenance_id
from ...implementation.provenance import dump

from .storage import Artifacts

logger = logging.getLogger(__name__)


class MaintenanceDiagnostics:
    def __init__(self, directory, snapshot, secrets=()):
        self.directory = directory / "diagnostics"
        self.snapshot = snapshot
        self.secrets = tuple(value for value in secrets if isinstance(value, str) and value)
        self.write_failures = 0

    def _write(self, name, record):
        try:
            payload = dump(
                {
                    "recorded_at": datetime.now(UTC).isoformat(),
                    "diagnostic_write_failures": self.write_failures,
                    **record,
                }
            )
            # Also redact known credentials if they were echoed into a prompt/result.
            for secret in self.secrets:
                payload = payload.replace(json.dumps(secret)[1:-1], "[REDACTED]")
                payload = payload.replace(secret, "[REDACTED]")
            Artifacts.write_text(self.directory / name, payload)
        except Exception:
            self.write_failures += 1
            logger.warning("Brief diagnostic write failed; maintenance remains available")

    def _snapshot(self):
        try:
            return self.snapshot()
        except Exception as exc:
            return {"snapshot_error_type": type(exc).__name__}

    def begin(self, **request):
        call_id = uuid4().hex
        self._write(
            f"{call_id}/request.json",
            {
                "call_id": call_id,
                "maintenance_id": maintenance_id.get(),
                "request": request,
                "state_before": self._snapshot(),
            },
        )
        return call_id

    def response(self, call_id, **response):
        self._write(
            f"{call_id}/response.json", {"call_id": call_id, "maintenance_id": maintenance_id.get(), **response}
        )

    async def publish(self, event):
        if isinstance(event, (MaintenanceFailed, ClaimsUpdated)):
            fields = asdict(event)
            # Claims are already in the snapshot. Do not duplicate every Claim here.
            if isinstance(event, ClaimsUpdated):
                fields = {
                    "revision": event.state.revision,
                    "rejected_operations": list(event.state.maintenance_rejections),
                }
            self._write(
                f"events/{uuid4().hex}.json",
                {
                    "maintenance_id": maintenance_id.get(),
                    "event_type": type(event).__name__,
                    "event": fields,
                    "state_after": self._snapshot(),
                },
            )
