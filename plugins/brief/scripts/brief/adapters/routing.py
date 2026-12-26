# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Resolve the maintenance profile once per Brief build, never from saved defaults."""

from __future__ import annotations

import os
import re
import stat
import sys
from typing import TYPE_CHECKING

from chrys.foundation.platform import get_platform
from chrys.service.extension_runtime import current_extension_scope
from chrys.service.llm import clients
from chrys.service.profiles.models.loader import load_profile_from_yaml
from chrys.service.profiles.models.options import effective_chat_options
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.profiles.models.schema import BoundModelProfile, ModelProfile

if TYPE_CHECKING:
    from chrys.app.tui.app import ChrysApp
    from chrys.extensions import ToolContext

    from .session.tool_session import ToolBrief


def session_app(runtime: ToolBrief) -> ChrysApp | None:
    """Only use the TUI engine that owns this invocation and its session directory."""
    if "textual.app" not in sys.modules:
        return None
    from textual.app import active_app

    app = active_app.get(None)
    if app is None:
        return None
    from chrys.app.tui.app import ChrysApp

    if not isinstance(app, ChrysApp) or not app.is_running:
        return None
    engine = app.engine
    directory = engine.session_dir
    if (
        not directory
        or engine.session_id != runtime.session_id
        or not runtime.directory.is_relative_to(directory / "extension-data")
    ):
        return None
    return app


def _local_profile(identity: str) -> ModelProfile:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identity):
        raise ValueError("Expected a local model profile ID")
    path = get_platform().config_dir / "models" / (identity + ".yaml")
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("Expected a regular model profile")
    profile = load_profile_from_yaml(path)
    if profile.id != identity:
        raise ValueError("Model profile ID does not match its file")
    return profile


def _headless_profile(session_id: str) -> ModelProfile:
    """iCode 0.41 keeps the resolved profile ID on the active wire client's observer.

    Keep private host and SDK access here. If the stack changes, the caller pauses
    maintenance. Never derive the selection from argv, chat model names or history.
    """
    scope = current_extension_scope.get()
    if scope is None or scope.models is None:
        raise ValueError("No current model transport")
    models = scope.models
    wire = models.client.inner.inner
    headers = wire._request_headers
    if not session_id or headers.session_id != session_id:
        raise ValueError("Model transport belongs to a different session")
    connection = wire._observer._connection
    profile = _local_profile(connection["model_profile_id"])
    if (
        profile.provider != connection["provider"]
        or profile.api_style != connection["api_style"]
        or profile.model_id != wire.model
        or clients.effective_model_base_url(profile).removesuffix("/") != wire.service_url().removesuffix("/")
        or (effective_chat_options(profile) or {}) != models.options
    ):
        raise ValueError("Model profile no longer matches the active transport")

    # A shared gateway can route different accounts to different services.
    # Compare in memory only. Never include headers or credentials in diagnostics.
    expected_headers = clients._build_default_headers(
        session_id,
        profile,
        parent_session_id=headers.parent_session_id,
        sdk_user_agent=clients._provider_sdk_user_agent(profile.provider),
    )
    key = clients._resolve_profile_api_key(profile) or os.environ.get(
        clients.PROVIDERS[profile.provider].api_key_env, ""
    )
    if wire.sdk_client._custom_headers != expected_headers or (wire.sdk_client.api_key or "") != key:
        raise ValueError("Model account no longer matches the active transport")
    return profile


def _effective_name(profile: ModelProfile) -> str:
    options = effective_chat_options(profile) or {}
    extra = options.get("extra_body")
    override = extra.get("model") if isinstance(extra, dict) else None
    return override or options.get("model") or profile.model_id


class AmbiguousProfileError(ValueError):
    """Two destinations share the same effective model identity."""


def _unique_destination(profile: ModelProfile) -> ModelProfile:
    """Auto-selection must never choose between different services under one public model name."""
    registry = ModelProfileRegistry()
    registry.load_all()
    name = _effective_name(profile)
    url = clients.effective_model_base_url(profile).removesuffix("/")
    for other in registry.list_profiles():
        if (
            other.provider == profile.provider
            and _effective_name(other) == name
            and clients.effective_model_base_url(other).removesuffix("/") != url
        ):
            raise AmbiguousProfileError("maintenance_profile_mismatch")
    return profile


def maintenance_profile(ctx: ToolContext, runtime: ToolBrief) -> ModelProfile:
    path = ctx.data_dir / "maintenance-profile.txt"
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        pass
    else:
        # An invalid override must never silently switch the destination.
        if not stat.S_ISREG(mode):
            raise ValueError("Expected a regular maintenance profile selector")
        return _local_profile(path.read_text(encoding="utf-8").strip())

    app = session_app(runtime)
    if app is None:
        return _unique_destination(_headless_profile(runtime.session_id))
    profile = app.engine.active_model_profile
    if profile is None or isinstance(profile, BoundModelProfile):
        raise ValueError("No local session model profile")
    return _unique_destination(profile)
