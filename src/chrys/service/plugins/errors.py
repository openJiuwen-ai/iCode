# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Typed exceptions for the plugin subsystem."""

from __future__ import annotations

from collections.abc import Sequence

from chrys.foundation.models.plugins import DiagnosticStage, PluginDiagnostic


class PluginError(Exception):
    """Base error for plugin operations carrying structured diagnostics."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "plugin_error",
        stage: DiagnosticStage = "validate",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message)
        self.code = code
        self.stage = stage
        self.diagnostics: tuple[PluginDiagnostic, ...] = (
            tuple(diagnostics) if diagnostics else (PluginDiagnostic(code=code, stage=stage, message=message),)
        )


class ManifestError(PluginError):
    """Raised when ``icode.plugin.yaml`` is missing, malformed, or violates schema rules."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "invalid_manifest",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage="validate", diagnostics=diagnostics)


class SourceError(PluginError):
    """Raised when a plugin source cannot be fetched, verified, or canonicalized."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "source_error",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage="fetch", diagnostics=diagnostics)


class StoreCorruptionError(PluginError):
    """Raised when a published store tree or blob fails integrity verification."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "store_corrupted",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage="runtime", diagnostics=diagnostics)


class StateError(PluginError):
    """Raised on authoritative plugin state failures."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "state_error",
        stage: DiagnosticStage = "apply",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage=stage, diagnostics=diagnostics)


class StateCorruptionError(StateError):
    """Raised when ``state.json`` is corrupted or missing despite prior commit evidence."""

    def __init__(self, message: str, *, code: str = "state_corrupted") -> None:
        super().__init__(message, code=code, stage="resolve")


class StateReadOnlyError(StateError):
    """Raised when the host lacks a capability listed in ``required_write_capabilities``."""

    def __init__(self, message: str, *, missing_capabilities: Sequence[str] = ()) -> None:
        self.missing_capabilities = tuple(missing_capabilities)
        super().__init__(message, code="state_read_only", stage="apply")


class PlanError(PluginError):
    """Raised when a plan cannot be built, verified, or applied."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "plan_error",
        stage: DiagnosticStage = "plan",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage=stage, diagnostics=diagnostics)


class PlanStaleError(PlanError):
    """Raised when state generation, revision, or read baseline moved since planning."""

    def __init__(self, message: str, *, code: str = "plan_stale") -> None:
        super().__init__(message, code=code, stage="apply")


class AuthorizationError(PluginError):
    """Raised when confirmation or an active grant is missing, invalid, or revoked."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "authorization_required",
        stage: DiagnosticStage = "apply",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage=stage, diagnostics=diagnostics)


class UnsupportedFeatureError(PluginError):
    """Raised when a required component kind or feature is unsupported in this host release."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "unsupported_feature",
        stage: DiagnosticStage = "resolve",
        diagnostics: Sequence[PluginDiagnostic] = (),
    ) -> None:
        super().__init__(message, code=code, stage=stage, diagnostics=diagnostics)


__all__ = [
    "AuthorizationError",
    "ManifestError",
    "PlanError",
    "PlanStaleError",
    "PluginError",
    "SourceError",
    "StateCorruptionError",
    "StateError",
    "StateReadOnlyError",
    "StoreCorruptionError",
    "UnsupportedFeatureError",
]
