"""Host-independent correlation for one serialized maintenance window."""

from contextvars import ContextVar

maintenance_id: ContextVar[str | None] = ContextVar("brief_maintenance_id", default=None)
