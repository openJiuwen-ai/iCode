# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Admission and diagnostics at the public configuration/probe boundaries."""

from __future__ import annotations

import asyncio
import traceback
from dataclasses import dataclass, replace

import pytest

from chrys.foundation.sandbox.configuration import resolve_configuration
from chrys.foundation.sandbox.models import Capability, CapabilityReport, SandboxDecision, SandboxError
from chrys.foundation.sandbox.preflight import check_requirements, preflight


def configuration(backend="process", *, enabled=True, requirements=None, options=None):
    return {
        "version": 1,
        "enabled": enabled,
        "profile": "selected",
        "on_unavailable": "warn",
        "profiles": {"selected": {"backend": backend, "require": requirements or {}, "options": options or {}}},
    }


@dataclass
class ReportingProbe:
    report: CapabilityReport

    def probe(self, decision: SandboxDecision) -> CapabilityReport:
        return self.report


@dataclass
class FailingProbe:
    error: BaseException

    def probe(self, decision: SandboxDecision) -> CapabilityReport:
        raise self.error


@pytest.mark.parametrize("backend", ["process", "jiuwenbox"])
@pytest.mark.parametrize("activated", [False, True])
def test_no_requirements_does_not_admit_an_unavailable_backend(backend, activated):
    options = {"network": "host"} if backend == "jiuwenbox" else {}
    decision = resolve_configuration(configuration(backend, options=options))
    assert decision is not None and not decision.required
    report = CapabilityReport(backend)
    with pytest.raises(SandboxError, match="backend_unavailable"):
        check_requirements(decision, report, activated=activated)
    with pytest.raises(SandboxError, match="backend_unavailable"):
        preflight(decision, {backend: ReportingProbe(report)})


@pytest.mark.parametrize(
    "error_type,code",
    [
        (TimeoutError, "probe_timeout"),
        (ConnectionError, "probe_unavailable"),
        (PermissionError, "probe_unavailable"),
        (OSError, "probe_unavailable"),
    ],
)
def test_expected_probe_failures_have_safe_common_diagnostics(error_type, code):
    decision = resolve_configuration(configuration())
    assert decision is not None
    probe = FailingProbe(error_type("token=private-test-token https://private.example/socket"))
    with pytest.raises(SandboxError, match=code) as caught:
        preflight(decision, {"process": probe})
    rendered = "".join(traceback.format_exception(caught.value))
    assert "private-test-token" not in rendered
    assert "private.example" not in rendered
    assert caught.value.__cause__ is None
    assert caught.value.__suppress_context__ is True


@pytest.mark.parametrize("error", [asyncio.CancelledError(), KeyboardInterrupt(), SystemExit(2), TypeError("bug")])
def test_probe_cancellation_and_programming_errors_are_not_reclassified(error):
    decision = resolve_configuration(configuration())
    assert decision is not None
    with pytest.raises(type(error)) as caught:
        preflight(decision, {"process": FailingProbe(error)})
    assert caught.value is error


def test_adapter_domain_error_keeps_its_identity():
    decision = resolve_configuration(configuration())
    assert decision is not None
    error = SandboxError("adapter_unavailable: backend dependency missing")
    with pytest.raises(SandboxError) as caught:
        preflight(decision, {"process": FailingProbe(error)})
    assert caught.value is error


@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("options", [{}, {"network": "guarded"}, {"network": "host"}])
def test_offline_requirement_conflicts_with_default_or_non_offline_mode(enabled, options):
    with pytest.raises(SandboxError, match="network_conflict"):
        resolve_configuration(
            configuration("jiuwenbox", enabled=enabled, requirements={"shell.network_offline": True}, options=options)
        )


@pytest.mark.parametrize("mode", ["offline", "guarded", "host"])
def test_mutually_exclusive_network_requirements_are_rejected(mode):
    with pytest.raises(SandboxError, match="network_conflict"):
        resolve_configuration(
            configuration(
                "jiuwenbox",
                requirements={"shell.network_offline": True, "shell.network_guarded": True},
                options={"network": mode},
            )
        )


@pytest.mark.parametrize("mode", ["offline", "host"])
def test_guarded_requirement_conflicts_with_a_different_mode(mode):
    with pytest.raises(SandboxError, match="network_conflict"):
        resolve_configuration(
            configuration("jiuwenbox", requirements={"shell.network_guarded": True}, options={"network": mode})
        )


@pytest.mark.parametrize("backend", ["process", "jiuwenbox"])
@pytest.mark.parametrize("ready,active", [(False, False), (True, False), (True, True)])
@pytest.mark.parametrize("activated", [False, True])
def test_empty_requirements_still_check_explicit_backend_state(backend, ready, active, activated):
    options = {"network": "host"} if backend == "jiuwenbox" else {}
    decision = resolve_configuration(configuration(backend, options=options))
    assert decision is not None and not decision.required
    report = CapabilityReport(backend, ready=ready, active=active)
    expected = (
        "invalid_probe"
        if active and not activated
        else "backend_unavailable"
        if not ready
        else "backend_inactive"
        if activated and not active
        else None
    )
    if expected:
        with pytest.raises(SandboxError, match=expected):
            check_requirements(decision, report, activated=activated)
    else:
        check_requirements(decision, report, activated=activated)
    if not activated:
        if expected:
            with pytest.raises(SandboxError, match=expected):
                preflight(decision, {backend: ReportingProbe(report)})
        else:
            assert preflight(decision, {backend: ReportingProbe(report)}) is report


@pytest.mark.parametrize("field", ["ready", "active"])
@pytest.mark.parametrize("value", [1, 0, "false", None])
def test_state_fields_require_booleans(field, value):
    with pytest.raises(SandboxError, match="invalid_capability_report"):
        CapabilityReport("process", **{field: value})


@pytest.mark.parametrize(
    "state",
    [
        {"active": True},
        {"available": frozenset({Capability.FILE_READ})},
        {
            "ready": True,
            "supported": frozenset({Capability.FILE_READ}),
            "available": frozenset({Capability.FILE_READ}),
            "enforced": frozenset({Capability.FILE_READ}),
        },
    ],
)
def test_state_and_capability_claims_must_be_consistent(state):
    with pytest.raises(SandboxError, match="invalid_capability_report"):
        CapabilityReport("process", **state)


def test_active_status_does_not_replace_required_protection():
    decision = resolve_configuration(configuration(requirements={"file_tools.read_boundary": True}))
    assert decision is not None
    capabilities = frozenset({Capability.FILE_READ})
    report = CapabilityReport("process", capabilities, capabilities, ready=True, active=True)
    with pytest.raises(SandboxError, match="requirements_not_met"):
        check_requirements(decision, report, activated=True)
    check_requirements(decision, replace(report, enforced=capabilities), activated=True)
    # A later unavailable snapshot cannot inherit a previous runtime's success.
    with pytest.raises(SandboxError, match="backend_unavailable"):
        check_requirements(decision, CapabilityReport("process", supported=capabilities), activated=True)


@pytest.mark.parametrize("activated", [False, True])
def test_disabled_decision_is_not_an_admission_authorization(activated):
    decision = resolve_configuration(configuration(enabled=False))
    assert decision is not None
    with pytest.raises(SandboxError, match="sandbox_disabled"):
        check_requirements(decision, CapabilityReport("process", ready=True, active=activated), activated=activated)
    assert preflight(decision, {"process": FailingProbe(AssertionError("must not probe"))}) is None


@pytest.mark.parametrize(
    "mode,required",
    [
        (None, {Capability.NETWORK_GUARDED}),
        ("guarded", {Capability.NETWORK_GUARDED}),
        ("offline", {Capability.NETWORK_OFFLINE}),
        ("host", set()),
    ],
)
def test_network_defaults_and_matching_requirements_remain_consistent(mode, required):
    options = {} if mode is None else {"network": mode}
    decision = resolve_configuration(
        configuration("jiuwenbox", requirements={cap.value: True for cap in required}, options=options)
    )
    assert decision is not None and decision.required == frozenset(required)
    assert decision.options.network == (mode or "guarded")


def test_false_requirement_does_not_disable_the_mode_or_request_its_opposite():
    decision = resolve_configuration(
        configuration("jiuwenbox", requirements={"shell.network_offline": False, "shell.network_guarded": False})
    )
    assert decision is not None and decision.required == frozenset({Capability.NETWORK_GUARDED})


def test_conflicting_network_settings_do_not_echo_endpoint_or_token():
    with pytest.raises(SandboxError, match="network_conflict") as caught:
        resolve_configuration(
            configuration(
                "jiuwenbox",
                requirements={"shell.network_offline": True},
                options={"url": "https://private.example", "token": "private-test-token"},
            )
        )
    assert "private" not in str(caught.value)


def test_unselected_network_profile_remains_inert_until_selected():
    doc = configuration()
    doc["profiles"]["other"] = {"backend": "jiuwenbox", "require": {"shell.network_offline": True}}
    decision = resolve_configuration(doc)
    assert decision is not None and decision.backend == "process"
    with pytest.raises(SandboxError, match="network_conflict"):
        resolve_configuration(doc, cli={"profile": "other"})
