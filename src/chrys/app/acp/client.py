# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Session extensions for an initialized ACP connection. Standard operations stay on the ACP client."""

from __future__ import annotations

from pathlib import PurePosixPath, PureWindowsPath
from typing import TYPE_CHECKING, Any

from chrys.foundation.guard import GuardStatus
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.sdk import ApprovalModeResult, RollbackPreview, WorkflowSummary
from chrys.service.mutations.diff_entries import (
    CONTENT_OMITTED_BACKUP_REMOVED,
    DiffFileEntry,
    DiffLoadResult,
    entry_has_visible_change,
)
from chrys.service.mutations.types import MutationOp
from chrys.service.workflows.discovery import SkippedSource

if TYPE_CHECKING:
    from acp.interfaces import Agent
    from acp.schema import InitializeResponse

_PREVIEW = "session/preview_rollback"
_COMMIT = "session/commit_rollback"


class SessionExtensions:
    """Bind optional iCode features to one session and its connection's handshake."""

    def __init__(self, agent: Agent, hello: InitializeResponse, session_id: str) -> None:
        self._agent = agent
        self._session_id = session_id
        capabilities = hello.agent_capabilities
        metadata = capabilities.field_meta if capabilities else None
        api = (metadata or {}).get("chrys")
        supported = api if isinstance(api, dict) and api.get("apiVersion") == 2 else {}
        self.diff_metadata = supported.get("diffMetadata") is True
        self.mode_result = supported.get("modeResult") is True
        sandbox = supported.get("sandbox") or {}
        self.sandbox = GuardStatus(state=sandbox.get("state", "inactive"), requested=sandbox.get("requested") is True)
        notifications = supported.get("notifications")
        self.turn_started = isinstance(notifications, list) and "chrys/turn_started" in notifications
        self.input_withdrawal = isinstance(notifications, list) and "chrys/input_withdrawn" in notifications
        methods = supported.get("methods")
        self.methods = frozenset(m for m in methods if isinstance(m, str)) if isinstance(methods, list) else frozenset()

    @property
    def can_rollback(self) -> bool:
        return _PREVIEW in self.methods and _COMMIT in self.methods

    async def _call(self, method: str, **params: Any) -> dict[str, Any]:
        if method not in self.methods or (method in (_PREVIEW, _COMMIT) and not self.can_rollback):
            raise NotImplementedError(f"The peer does not support {method}.")
        return await self._agent.ext_method(method, {"sessionId": self._session_id, **params})

    async def set_mode(self, mode: str, *, save_default: bool = False) -> ApprovalModeResult | None:
        """Legacy peers acknowledge the switch without an authoritative receipt."""
        if save_default:
            raise PermissionError("This binding can only change the session approval mode.")
        response = await self._agent.set_session_mode(mode_id=mode, session_id=self._session_id)
        if not self.mode_result or response is None:
            return None
        result = (response.field_meta or {}).get("chrys", {}).get("modeResult")
        if result is None:
            return None
        return ApprovalModeResult(
            mode=result["mode"],
            session_id=self._session_id,
            revision=result["revision"],
            warning_codes=tuple(result["warningCodes"]),
        )

    async def settings_options(self) -> list[dict[str, Any]]:
        """Return the saved, process and session values advertised by this host."""
        return (await self._call("settings/options"))["options"]

    async def set_config_option(self, key: str, value: object | None) -> dict[str, Any]:
        """Persist a host default and reload this session. None clears the default."""
        return await self._call("session/set_config_option", key=key, value=value)

    async def set_workspace(self, primary_cwd: str) -> dict[str, Any]:
        return await self._call("session/set_workspace", primaryCwd=primary_cwd)

    async def diff(self, *, path: str | None = None, turn: int | None = None) -> dict[str, Any]:
        return await self._call("session/diff", path=path, turn=turn)

    async def diff_entries(self, *, path: str, turn: int | None = None) -> list[DiffFileEntry]:
        """Decode one recorded file for the same viewer used by the local session."""
        result = await self.diff(path=path, turn=turn)
        return [_diff_entry(row) for row in result["entries"]]

    async def diff_summary(self) -> DiffLoadResult:
        """Request net changes only from peers that can omit file contents."""
        if not self.diff_metadata:
            raise NotImplementedError("The peer does not support diff metadata.")
        result = await self._call("session/diff", includeContent=False)
        entries = (_diff_entry(row, metadata=True) for row in result["entries"])
        return DiffLoadResult([entry for entry in entries if entry_has_visible_change(entry)], {}, 0)

    async def diff_detail(self, entry: DiffFileEntry) -> DiffFileEntry:
        """Never attach a newer revision of a file to an open change list."""
        rows = await self.diff_entries(path=entry.path)
        if len(rows) == 1:
            detail = rows[0]
            if (detail.path, detail.operation, detail.before_hash, detail.after_hash) == (
                entry.path,
                entry.operation,
                entry.before_hash,
                entry.after_hash,
            ):
                return detail
        raise ValueError("This file has changed. Reopen /diff to refresh the list.")

    async def history(self, cwd: str) -> dict[str, Any]:
        return await self._call("session/history", cwd=cwd)

    async def retry(self, text: str | None = None) -> dict[str, Any]:
        return await self._call("session/retry", **({"text": text} if text is not None else {}))

    async def list_workflows(self) -> tuple[list[WorkflowSummary], tuple[SkippedSource, ...]]:
        payload = await self._call("workflows/list")
        return (
            [
                WorkflowSummary(row["id"], row["source"], row["layout"], row["title"], row["path"])
                for row in payload["workflows"]
            ],
            tuple(
                SkippedSource(item["path"], item["reason"], item["sourceKind"], item["workflowId"])
                for item in payload["skipped"]
            ),
        )

    async def run_workflow(self, workflow_id: str, *, input_text: str = "", timeout: float = 0.0) -> dict[str, Any]:
        """Run a built-in or previously confirmed workflow in the session workspace."""
        return await self._call("workflows/run", workflowId=workflow_id, input=input_text, timeout=timeout)

    async def cancel_workflow(self, run_id: str) -> bool:
        return (await self._call("workflows/cancel", runId=run_id))["cancelled"]

    async def preview_rollback(self, target_turn: int) -> RollbackPreview:
        data = await self._call(_PREVIEW, targetTurn=target_turn)
        if data["sessionId"] != self._session_id or data["targetTurn"] != target_turn:
            raise ValueError("The peer returned a different rollback target.")
        return RollbackPreview(
            preview_id=data["previewId"],
            session_id=self._session_id,
            target_turn=target_turn,
            paths=tuple(data["paths"]),
            recovery_only=tuple(data["recoveryOnly"]),
            exclusions=tuple((item["path"], item["reason"]) for item in data["exclusions"]),
            warnings=tuple(data["warnings"]),
            blocked=data["blockedByMissingBackup"],
        )

    async def commit_rollback(
        self, preview: RollbackPreview, *, revert_changes: bool = False, selected_paths: list[str] | None = None
    ) -> dict[str, Any]:
        preview.require_session(self._session_id)
        return await self._call(
            _COMMIT,
            previewId=preview.preview_id,
            targetTurn=preview.target_turn,
            revertChanges=revert_changes,
            selectedPaths=selected_paths,
        )


def _diff_entry(row: dict[str, Any], *, metadata: bool = False) -> DiffFileEntry:
    path = row["path"]
    relative = row.get("relPath", path)
    # The recorded absolute path identifies the host's separators even on a different OS.
    host_path = PurePosixPath(relative) if path.startswith("/") else PureWindowsPath(relative)
    return DiffFileEntry(
        path=path,
        rel_path=sanitize_legacy_scalar(relative),
        host_parts=() if host_path.anchor or host_path.parts[:1] == ("..",) else host_path.parts,
        operation=MutationOp(row["operation"]),
        old_path=None,
        before_text="" if metadata else row["beforeText"],
        after_text="" if metadata else row["afterText"],
        is_binary=False if metadata else row["isBinary"],
        encoding=sanitize_legacy_scalar(row.get("encoding", "")),
        bytes_changed=row["bytesChanged"],
        before_hash=row["beforeHash"],
        after_hash=row["afterHash"],
        contested=row.get("contested", False),
        inferred=row.get("inferred", False),
        content_omitted=CONTENT_OMITTED_BACKUP_REMOVED if row.get("contentUnavailable") else "",
    )
