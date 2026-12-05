# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Capability admission checks, without starting engines or executing commands."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Protocol

from chrys.foundation.sandbox.models import CapabilityReport, SandboxDecision, SandboxError


class SandboxProbe(Protocol):
    """Trusted adapter seam for preflight only; not an execution/lifecycle API.

    Probe implementations must not activate confinement, spawn a service or
    execute commands. Network negotiation and runtime ownership are deferred.
    """

    def probe(self, decision: SandboxDecision) -> CapabilityReport: ...


def check_requirements(decision: SandboxDecision, report: CapabilityReport, *, activated: bool = False) -> None:
    """Check availability before activation, actual enforcement after it.

    ``warn`` never overrides a mandatory requirement or a mismatched report.
    The caller must obtain a fresh report for its owned runtime after activation;
    this function cannot independently establish kernel enforcement.
    """
    if not decision.enabled:
        raise SandboxError("sandbox_disabled: disabled decisions cannot authorize activation")
    if report.backend != decision.backend:
        raise SandboxError("backend_mismatch: capability report belongs to a different backend")
    if not activated and report.active:
        raise SandboxError("invalid_probe: preflight cannot claim activation")
    if not report.ready:
        raise SandboxError("backend_unavailable: selected backend is not ready")
    if activated and not report.active:
        raise SandboxError("backend_inactive: selected backend is not active")
    effective = report.enforced if activated else report.available
    missing = decision.required - effective
    if missing:
        names = ", ".join(sorted(missing))
        raise SandboxError(f"requirements_not_met: {names}")


def preflight(decision: SandboxDecision, adapters: Mapping[str, SandboxProbe]) -> CapabilityReport | None:
    """Probe only the selected trusted adapter; disabled never touches adapters.

    There is no production registry, discovery or automatic fallback. The caller
    owns the registry; user configuration can select an ID, never an import path.
    No decision/report produced here means sandbox activation has occurred.
    Expected OS/transport failures have safe diagnostics. Adapters translate
    library-specific transport errors to OSError/TimeoutError or SandboxError;
    cancellation, process control and programming errors propagate unchanged.
    """
    if not decision.enabled:
        return None
    adapter = adapters.get(decision.backend)
    if adapter is None:
        raise SandboxError("adapter_unavailable: selected backend has no registered adapter")
    try:
        report = adapter.probe(decision)
    except TimeoutError:
        raise SandboxError("probe_timeout: sandbox probe timed out") from None
    except OSError:
        raise SandboxError("probe_unavailable: sandbox probe could not access its backend") from None
    check_requirements(decision, report)
    return report
