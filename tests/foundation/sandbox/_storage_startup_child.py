# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A real CLI restore/save process; only the external model is scripted."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shlex
import sys
import time
from functools import partial
from pathlib import Path
from unittest.mock import patch

_STARTED = time.monotonic()


def _phase(name: str) -> None:
    sys.stderr.write(f"storage probe: {name} at {time.monotonic() - _STARTED:.3f}s\n")
    sys.stderr.flush()


def main() -> None:
    _phase("imports")
    from chrys.app.cli import app, run
    from chrys.foundation import guard
    from chrys.foundation.config.settings import resolve_sessions_dir
    from chrys.foundation.platform import get_platform
    from chrys.foundation.sandbox.process import client as sandbox_client
    from chrys.foundation.util.session_ids import session_short_id
    from chrys.orchestration.engine.build import builder
    from chrys.orchestration.session_host import ChrysSessionHost
    from chrys.service.llm.mock import MockChatClient, MockResponse
    from chrys.service.profiles.agents.schema import ToolsConfig
    from chrys.service.state.store import JsonFileStateStore
    from chrys.service.workspaces.registry import WorkspaceRegistry
    from tests.orchestration import _session_host_helpers as helpers
    from tests.service.state._store_helpers import legacy_envelope
    from tests.support.secure_files import plant_owner_only_bytes

    _phase("imports complete")
    prepare, resume, root_arg, phase, sid = sys.argv[1:]
    case = prepare if phase == "prepare" else resume
    root = Path(root_arg).resolve()
    os.chdir(root)
    config = get_platform().config_dir
    saved, outside = root / "workspace", root / "outside"
    store_root = config if case in {"default", "invalid"} else root / "custom storage"
    sessions = store_root / "sessions"
    reference = root / "reference"
    registered = case.startswith("registered-")
    if phase == "prepare":
        for path in (config, saved / ".chrys", outside):
            path.mkdir(parents=True, exist_ok=True)
        if case != "new":
            sessions.mkdir(parents=True)
            plant_owner_only_bytes(
                sessions / f"{session_short_id(sid)}.json",
                json.dumps(
                    legacy_envelope(sid, primary_cwd=str(saved), working_dirs=[str(saved)], agent_profile="Headless")
                ).encode(),
            )
        plant_owner_only_bytes(saved / ".chrys/settings.yaml", b"sandbox.files.enabled: true\n")
        (saved / "inside.txt").write_text("INSIDE_CANARY")
        (outside / "secret.txt").write_text("OUTSIDE_CANARY")
    if phase == "prepare" or (prepare != resume and not registered):
        doc = {"workdir.config_enabled": True, "storage.session_root_dir": str(store_root)}
        if case == "nested":
            doc = {"workdir.config_enabled": True, "storage": {"session_root_dir": str(store_root)}}
        if case in {"env", "both"}:
            doc["storage.session_root_dir"] = "" if case == "env" else str(root / "wrong storage")
        if case == "invalid":
            invalid = root / "not-a-directory"
            invalid.write_text("file")
            doc["storage.session_root_dir"] = str(invalid)
        if case == "symlink":
            link = root / "linked storage"
            link.symlink_to(store_root, target_is_directory=True)
            doc["storage.session_root_dir"] = str(link)
        if case.startswith("common-"):
            doc["workdir.config_enabled"] = False
            doc["sandbox"] = {"backend": "process", "enabled": case == "common-enabled"}
        if case == "cli-on":
            # Only the CLI flag can enable confinement in this case.
            doc["workdir.config_enabled"] = False
            doc["sandbox.files.enabled"] = False
        if case == "explicit-user":
            doc["workdir.config_enabled"] = False
            doc["sandbox.files.enabled"] = True
        settings = config / "settings.yaml"
        if phase == "resume":
            # plant_owner_only_bytes appends to an existing file.
            settings.unlink()
        plant_owner_only_bytes(settings, json.dumps(doc).encode())
    if phase == "prepare" and registered:
        reference.mkdir()
        (reference / "reference.txt").write_text("REFERENCE_CANARY")
        registry = WorkspaceRegistry()
        workspace = registry.create("Runtime", str(saved), [str(reference)])
        registry.set_session_workspace(sid, workspace.id)
        if case == "registered-alias":
            (root / "workspace-link").symlink_to(saved, target_is_directory=True)
    # This helper runs in a fresh interpreter for each phase. Keep pytest
    # and its plugin dependencies in the parent process.
    with contextlib.ExitStack() as stack:
        if case in {"env", "both"}:
            os.environ["CHRYS_SESSION_ROOT_DIR"] = str(store_root)
        responses = [
            MockResponse(
                tool_calls=[
                    ("read_file", f"{phase}-inside-read", {"path": str(saved / "inside.txt")}),
                    ("read_file", f"{phase}-outside-read", {"path": str(outside / "secret.txt")}),
                    (
                        "write_file",
                        f"{phase}-inside-write",
                        {"path": str(saved / "created.txt"), "content": "CREATED_INSIDE", "overwrite": True},
                    ),
                    (
                        "write_file",
                        f"{phase}-outside-write",
                        {"path": str(outside / "created.txt"), "content": "MUST_NOT_WRITE"},
                    ),
                    (
                        "write_file",
                        f"{phase}-storage-write",
                        {"path": str(sessions / "model-created.txt"), "content": "MUST_NOT_WRITE"},
                    ),
                ]
            ),
            MockResponse(text="ACTIVE_RESTORE_DONE"),
        ]
        if registered:
            responses[0].tool_calls.extend(
                [
                    ("read_file", f"{phase}-reference-read", {"path": str(reference / "reference.txt")}),
                    (
                        "write_file",
                        f"{phase}-reference-write",
                        {"path": str(reference / "created.txt"), "content": "REFERENCE_WRITTEN", "overwrite": True},
                    ),
                    (
                        get_platform().shell.name,
                        f"{phase}-reference-shell",
                        {
                            "command": "cat " + shlex.quote(str(reference / "reference.txt")),
                            "reason": "Verify the reference directory",
                        },
                    ),
                ]
            )
        model = MockChatClient(responses=responses)
        stack.enter_context(patch.object(builder, "create_client", autospec=True, return_value=model))
        _, models = helpers._make_settings_and_models()
        profile = helpers._make_profile()
        profile.tools = ToolsConfig(builtins=["filesystem.read", "filesystem.write", "shell"])
        profiles = helpers._make_agent_registry(profile)
        host = partial(ChrysSessionHost, agent_registry=profiles, model_registry=models)
        stack.enter_context(patch.object(run, "ChrysSessionHost", host))
        args = ["icode", "run", "-a", "Headless", "Execute the requested checks.", "--json"]
        args += (
            ["-C", str(saved)]
            if case == "new" and phase == "prepare"
            else ["-s", session_short_id(sid) if case == "registered-empty-short" else sid]
        )
        if registered and case != "registered-omitted":
            selected = {
                "registered-same": str(saved),
                "registered-relative": "workspace",
                "registered-alias": str(root / "workspace-link"),
                "registered-empty": "",
                "registered-empty-short": "",
            }[case]
            args += ["-C", selected]
        if case == "cli-on":
            args.insert(1, "--sandbox")
        if case == "disabled":
            args.insert(1, "--no-sandbox")
        enable_sandbox = app._enable_sandbox

        def traced_startup(argv: list[str]) -> list[str]:
            _phase("guard startup")
            rest = enable_sandbox(argv)
            _phase("guard ready")
            return rest

        stack.enter_context(patch.object(app, "_enable_sandbox", traced_startup))
        stack.enter_context(patch.object(sys, "argv", args))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            _phase("CLI start")
            code = app.main()
            _phase("CLI complete")
        payloads = [json.loads(line) for line in output.getvalue().splitlines() if line.startswith("{")]
        sid = payloads[-1].get("session_id", sid) if payloads else sid
        runtime = sandbox_client.runtime()
        meta = JsonFileStateStore().resolve_startup_session_sync(sid)
        messages = model.call_history[-1][0] if model.call_history else []
        registered_workspace = WorkspaceRegistry().snapshot().session_workspace(sid)
        sys.stdout.write(
            "@@RESULT@@"
            + json.dumps(
                {
                    "case": case,
                    "phase": phase,
                    "session_id": sid,
                    "exit_code": code,
                    "active": guard.current().active,
                    "confined": runtime.main_confined if runtime else False,
                    "storage_correct": resolve_sessions_dir(create=False) == sessions,
                    "restored_cwd": meta.primary_cwd if meta else None,
                    "working_dirs": [item.path for item in registered_workspace.working_dirs]
                    if registered_workspace is not None
                    else (meta.working_dirs if meta else []),
                    "model_calls": len(model.call_history),
                    "tool_messages": [message.to_dict() for message in messages],
                }
            )
            + "\n"
        )


if __name__ == "__main__":
    main()
