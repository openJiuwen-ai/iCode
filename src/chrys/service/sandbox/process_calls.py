# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The sandbox's part in one agent's tool calls (``chrys.service.sandbox.tool_calls.ToolCalls``).

Each call runs in its session's scope: files it opens and programs it starts
are confined to the workspace and the session's grants. A path the call names
outside them is either readable for this turn (the person named it in their
own message), granted after asking (manual approval, not for sub-agents), or
refused before the tool runs. Refusals the kernel made while the tool ran are
reported afterwards, to the session's trajectory and to the frontends.
"""

from __future__ import annotations

import asyncio
import contextlib
import uuid
from typing import TYPE_CHECKING, Any

from chrys.foundation.events.types import SandboxAccessDenied
from chrys.foundation.sandbox.process import client as sandbox_client
from chrys.foundation.sandbox.process import policy
from chrys.foundation.sandbox.process import reads as sandbox_reads
from chrys.foundation.sandbox.process.grants import GrantStoreBusy
from chrys.foundation.trajectory.context import current_tool_operation_id, current_trajectory
from chrys.foundation.trajectory.event_types import EventType
from chrys.foundation.util.session_ids import session_short_id

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from chrys.foundation.models.approval_reuse import ApprovalReuseOffer
    from chrys.foundation.models.execution_validity import ExecutionValidity
    from chrys.foundation.sandbox.process.grants import GrantAccess
    from chrys.foundation.sandbox.process.policy import Scope
    from chrys.service.sandbox.tool_calls import ToolCallHost


_GRANT_WAIT_SECONDS = 2.0


class SandboxToolCalls:
    def __init__(self, rt: sandbox_client.Runtime, host: ToolCallHost) -> None:
        self._rt = rt
        self._host: ToolCallHost | None = host
        self._key = host.session_id or "default"
        # Tag temporary grants with this owner so concurrent siblings sharing a
        # session scope (such as parallel workflow nodes) only expire their own.
        self._owner_id = uuid.uuid4().hex
        rt.hold_scope(self._key)
        if host.can_request:
            rt.register_owner(self._key, self._owner_id)
        self._closed = False

    async def run(self, context: Any, proceed: Callable[[], Awaitable[None]]) -> None:
        rt, host = self._rt, self._require_host()
        validity = host.execution_validity
        validity.require_valid()
        roots = host.workspace_roots or ([host.workspace_cwd] if host.workspace_cwd else [])
        scope = sandbox_reads.scope_for(host.session_id, roots, host.workspace_cwd)
        call_id = host.tool_call_id(context)
        # Sub-agents (can_request=False) share their parent's grants and do not
        # revoke them on end_turn(), so never attach them as independent owners.
        owner_id = self._owner_id if host.can_request else ""
        with (
            sandbox_client.scoped(scope, owner=owner_id),
            sandbox_client.collect_tool_denials(scope.key, call_id) as denials,
        ):
            tool_name = context.function.name
            tool_kind = host.tool_kind(context)
            paths = await asyncio.to_thread(
                sandbox_reads.candidate_paths, tool_kind, context.arguments, host.workspace_cwd
            )
            validity.require_valid()
            self._require_host()
            targets = await asyncio.to_thread(self._write_targets, context, tool_kind, host.workspace_cwd)
            validity.require_valid()
            self._require_host()
            await self._grant_mentions(scope, tool_name, validity)
            call_grants: list[str] = []
            try:
                admitted = True
                for blocked in sandbox_reads.blocked_paths(scope, paths):
                    admitted = await self._admit(context, scope, blocked, tool_name, call_grants, validity)
                    if not admitted:
                        break
                if admitted:
                    for blocked in sandbox_reads.blocked_writes(scope, targets):
                        admitted = await self._admit(
                            context, scope, blocked, tool_name, call_grants, validity, access="write"
                        )
                        if not admitted:
                            break
                if admitted:
                    validity.require_valid()
                    self._require_host()
                    await proceed()
            finally:
                for grant_id in call_grants:
                    rt.revoke(grant_id)
                if denials and validity.is_valid and not self._closed:
                    await self._report(tuple(denials), tool_name, call_id)

    def _write_targets(self, context: Any, tool_kind: str, cwd: str | None) -> list[str]:
        """Only a bound file tool may use host storage. Never grant it to a process."""
        targets = sandbox_reads.write_targets(tool_kind, context.arguments, cwd)
        if len(targets) != 1:
            return targets
        from chrys.service.tools.builtins.filesystem import FilesystemTools
        from chrys.service.tools.session_tmp import is_in_session_storage, session_tmp_root

        writer = FilesystemTools.writer_of(context.function)
        root = session_tmp_root(self._rt.sessions_dir / session_short_id(self._key))
        if (
            writer
            and writer.session_id == self._key
            and writer.tmp_root == root
            and is_in_session_storage(root, self._rt.sessions_dir)
        ):
            raw = context.arguments.get("path")
            if (
                isinstance(raw, str)
                and writer.is_temporary_path(raw)
                and not policy.is_protected(targets[0], self._rt.settings.floor_extra)
            ):
                with contextlib.suppress(OSError, ValueError):
                    tmp = writer.temporary_file(raw)
                    if tmp and str(tmp.path) == targets[0]:
                        return []
        return targets

    async def _grant_mentions(self, scope: Scope, tool_name: str, validity: ExecutionValidity) -> None:
        """Honor user-selected paths even when the first tool is a shell command."""
        host = self._require_host()
        if not host.can_request:  # Sub-agents share the parent's grants.
            return
        messages = host.user_messages()
        if not any("@" in message for message in messages):
            return
        mentions = await asyncio.to_thread(sandbox_reads.mentioned_paths, messages, host.workspace_cwd)
        validity.require_valid()
        if self._require_host().user_messages() != messages:
            return  # User input was withdrawn or replaced during resolution.
        self._rt.grant_mentions(scope, mentions, tool_name)

    def prepare_workspace_activation(self) -> Callable[[], None]:
        return self._rt.prepare_workspace_activation(self._key, self._require_host().workspace_roots)

    def end_turn(self) -> None:
        if self._host is not None and self._host.can_request:
            owner_id, self._owner_id = self._owner_id, uuid.uuid4().hex
            self._rt.register_owner(self._key, self._owner_id)
            self._rt.end_turn(self._key, owner=owner_id)

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            host, self._host = self._host, None
            if host is not None and host.can_request:
                self._rt.deregister_owner(self._key, self._owner_id)
            self._rt.release_scope(self._key)

    def _require_host(self) -> ToolCallHost:
        if self._host is None:
            raise asyncio.CancelledError("sandbox tool-call owner is closed")
        return self._host

    async def _report(self, denials: tuple[sandbox_client.Denial, ...], tool_name: str, call_id: str) -> None:
        """Pass this call's refusals on to the session's trajectory and frontends."""
        rt = self._rt
        host = self._require_host()
        for denial in denials:
            if denial.outcome == "granted":
                continue
            tool = denial.tool or tool_name
            trajectory = current_trajectory()
            if trajectory is not None:
                draft = trajectory.draft(
                    EventType.SANDBOX_ACCESS_DENIED,
                    payload={
                        "path": rt.logged_path(denial.path),
                        "tool": tool,
                        "outcome": denial.outcome,
                        "access": denial.access,
                        **({"tool_call_id": call_id} if call_id else {}),
                    },
                    parent_operation_id=current_tool_operation_id(),
                )
                # Recording never stands in the way of the refusal it describes.
                with contextlib.suppress(Exception):
                    trajectory.sink.emit_soon(draft)
            await host.publish(
                SandboxAccessDenied(
                    session_id=host.session_id,
                    path=denial.path,
                    tool=tool,
                    outcome=denial.outcome,
                    access=denial.access,
                    tool_call_id=call_id,
                )
            )

    async def _apply_answer(
        self,
        scope: Scope,
        path: str,
        remember: str,
        access: GrantAccess,
        offer: ApprovalReuseOffer | None,
        validity: ExecutionValidity,
    ) -> str | None:
        # Only lock acquisition may be retried. A cancelled pass must never
        # leave behind a queued writer, or commit for a different folder.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + _GRANT_WAIT_SECONDS
        while True:
            try:
                return sandbox_reads.apply_answer(scope, path, remember, access)
            except GrantStoreBusy:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise
                await asyncio.sleep(min(0.05, remaining))
                validity.require_valid()
                self._require_host()
                if sandbox_reads.offer_for(path, access) != offer:
                    raise

    async def _admit(
        self,
        context: Any,
        scope: Scope,
        blocked: sandbox_reads.Blocked,
        tool_name: str,
        call_grants: list[str],
        validity: ExecutionValidity,
        *,
        access: GrantAccess = "read",
    ) -> bool:
        """Ask the person to grant a read or write the sandbox would refuse; ``False`` sets the refusal."""
        rt, host = self._rt, self._require_host()
        validity.require_valid()
        can_ask = host.may_ask() and host.can_request and not blocked.protected
        rejected = False
        if can_ask:
            kind, verb = (
                (sandbox_reads.WRITE_TOOL_KIND, "writing")
                if access == "write"
                else (sandbox_reads.TOOL_KIND, "reading")
            )
            offer = sandbox_reads.offer_for(blocked.path, access)
            response = await host.ask(
                context,
                path=blocked.path,
                tool_name=tool_name,
                kind=kind,
                intent=f"Allow {verb} {blocked.path} (outside the workspace)",
                offer=offer,
            )
            # Use the call-entry lifetime even if the host has bound a new pass.
            validity.require_valid()
            self._require_host()
            if response is not None and response.approved:
                remember = response.remember_choice if offer is not None else ""
                try:
                    call_grant = await self._apply_answer(scope, blocked.path, remember, access, offer, validity)
                except sandbox_client.SandboxDenied:
                    blocked = sandbox_reads.Blocked(blocked.path, protected=True)
                except OSError, ValueError:
                    if not remember.endswith(("_SESSION", "_WORKDIR")):
                        raise
                    rt.record_denial(blocked.path, scope.key, tool_name, "grant_failed", access)
                    host.refuse(
                        context,
                        f"Error: sandbox: could not save {access} access for {blocked.path}. "
                        "The tool was not run. Check the sandbox grant files or allow this call only.",
                    )
                    return False
                else:
                    if call_grant is not None:
                        call_grants.append(call_grant)
                    rt.record_denial(blocked.path, scope.key, tool_name, "granted", access)
                    return True
            rejected = response is not None
        outcome = "protected" if blocked.protected else "declined" if rejected else "refused"
        rt.record_denial(blocked.path, scope.key, tool_name, outcome, access)
        host.refuse(
            context, sandbox_reads.refusal(blocked, tool_name, can_ask=can_ask, rejected=rejected, access=access)
        )
        return False
