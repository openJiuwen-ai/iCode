# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Match a follow-up withdrawal against previously observed file operations."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from chrys.foundation.util.session_ids import normalized_session_id
from chrys.service.approval.baseline_evidence import SESSION_SCOPE, Example
from chrys.service.approval.baseline_rules import same_target

# A correction has a target and an explicit instruction about permission. Match the
# entire clause after removing its target, so negation of *asking* and quoted or
# conditional instructions do not silently become durable counterexamples.
_REFER_BACK = re.compile(
    r"刚才(?:的)?|上次(?:的)?|(?:这|那)(?:个|种)操作|(?:这|那)个文件|那次(?:操作)?|"
    r"\b(?:(?:for|on|to) )?(?:that|this|the previous|previous) (?:call|action|operation|file)\b",
    re.IGNORECASE,
)
WORKSPACE_SCOPE = re.compile(
    r"(?:在)?(?:这个|该|本|当前)(?:工作区|项目)(?:中|里|内)?|\b(?:in |for )?(?:this|the current) (?:workspace|project)\b",
    re.IGNORECASE,
)
_ZH_WITHDRAW = re.compile(
    r"(?:以后|今后|下次)?(?:的?(?:操作|修改|编辑|覆盖|创建|新建|写入|改文档|改))?(?:时|前)?(?:请)?"
    r"(?:(?:还是|每次都要|都要|都|需要|必须|要)?(?:先)?(?:问我|询问我|征得我同意)|"
    r"(?:不要|别|不再|禁止)(?:再)?(?:免审|自动(?:批准|放行|通过)|直接放行|修改|编辑|覆盖|创建|新建|写入|改)|"
    r"(?:撤销|取消)(?:对)?(?:的)?(?:免审|自动批准|授权)(?:规则)?)"
)
_EN_WITHDRAW = re.compile(
    r"(?:(?:from now on|next time) )?(?:please )?(?:(?:always )?ask (?:me )?(?:first|"
    r"before (?:editing|writing|overwriting|creating|modifying)(?: it)?)|"
    r"(?:always )?ask me|(?:never|do not|don't|stop) (?:auto[- ]approv(?:e|ing)(?: (?:edits|changes)(?: to)?)?|"
    r"creat(?:e|ing)|edit(?:ing)?|modify(?:ing)?|overwrit(?:e|ing)|writ(?:e|ing))|"
    r"(?:revoke|withdraw) (?:the )?(?:approval|permission|authorization)(?: for)?)"
    r"(?: (?:again|from now on|next time))?",
    re.IGNORECASE,
)


_OPERATION_WORDS = {
    "file.create": re.compile(r"创建|新建|\bcreat(?:e|ing)\b", re.IGNORECASE),
    "file.overwrite": re.compile(r"覆盖|\boverwrit(?:e|ing)\b", re.IGNORECASE),
    "file.edit": re.compile(r"编辑|\bedit(?:s|ing)?\b", re.IGNORECASE),
}


def _requested_operations(instruction: str) -> set[str]:
    # Only specific verbs identify an operation. Generic changes still need a unique call.
    operations = {op for op, pattern in _OPERATION_WORDS.items() if pattern.search(instruction)}
    if not operations and re.search(r"写入|\bwrit(?:e|ing)\b", instruction, re.IGNORECASE):
        return {"file.create", "file.overwrite"}
    return operations


@dataclass(frozen=True)
class ObservedCall:
    example: Example
    requested_path: str | None

    def spellings(self) -> set[str]:
        """Use the alias observed at approval time. Never follow a historical link during replay."""
        root = Path(self.example.root)
        names = set()
        for raw in (self.example.path, self.requested_path):
            if not raw or ".." in Path(raw).parts:
                continue
            path = Path(raw)
            if path.is_absolute():
                if not path.is_relative_to(root):
                    continue
                path = path.relative_to(root)
            names.add(raw)
            names.update(
                (str(path), path.as_posix(), "./" + path.as_posix(), str(root / path), (root / path).as_posix())
            )
        return names

    def mentions(self, quoted: set[str], unquoted: str) -> set[str]:
        """A named correction needs a recorded spelling or a confirmed alias."""
        names = self.spellings()
        found = set(quoted)
        for name in names:
            # Require backticks for a single word which could itself be permission wording.
            if "/" in name or "." in name or "\\" in name:
                pattern = rf"(?<![A-Za-z0-9_./\\-]){re.escape(name)}(?![A-Za-z0-9_/\\-]|\.[\w./-])"
                found.update(re.findall(pattern, unquoted, re.IGNORECASE))
        matches = set()
        for name in found:
            if name in names:
                matches.add(name)
                continue
            path = Path(name)
            if path.is_absolute():
                if not path.is_relative_to(self.example.root):
                    continue
                path = path.relative_to(self.example.root)
            # An unknown identity can preserve an existing veto, but cannot
            # establish which call the user meant to withdraw.
            if same_target(self.example.root, self.example.path, path.as_posix()) is True:
                matches.add(name)
        return matches


def withdrawn_calls(
    query: str, calls: list[ObservedCall], turn: int, *, message_id: str | None, session: str | None, require_path: bool
) -> list[Example]:
    if not calls or len(query) > 8000:
        return []
    quoted = set(re.findall(r"`([^`]+)`", query))
    unquoted = re.sub(r"`[^`]+`", " ", query)
    targets = []
    spellings = set()
    for observed in calls:
        matches = observed.mentions(quoted, unquoted)
        if matches:
            targets.append(observed.example)
            spellings.update(matches)
    scoped = SESSION_SCOPE.search(query) or WORKSPACE_SCOPE.search(query)
    if not targets and not require_path and (_REFER_BACK.search(query) or scoped):
        targets = [item.example for item in calls]
    if not targets:
        return []
    # Strip paths before reading verbs. A filename such as edit.md supplies no operation.
    instruction = query
    for path in sorted(spellings, key=len, reverse=True):
        instruction = instruction.replace(f"`{path}`", " ")
        if "/" in path or "." in path or "\\" in path:
            instruction = instruction.replace(path, " ")
    instruction = _REFER_BACK.sub(" ", instruction).replace("\u2019", "'")
    local = bool(SESSION_SCOPE.search(instruction))
    shared = bool(WORKSPACE_SCOPE.search(instruction))
    session_id = normalized_session_id(session) if isinstance(session, str) else None
    if local and shared:
        return []
    instruction = WORKSPACE_SCOPE.sub(" ", SESSION_SCOPE.sub(" ", instruction))
    clauses = [part.strip() for part in re.split(r"[,\uFF0C。.\uFF01!;\uFF1B\n]+", instruction) if part.strip()]
    if clauses and all(
        _ZH_WITHDRAW.fullmatch("".join(part.split())) or _EN_WITHDRAW.fullmatch(" ".join(part.split()))
        for part in clauses
    ):
        operations = _requested_operations(instruction)
        if operations:
            targets = [item for item in targets if item.operation in operations]
        if not targets or any(not targets[0].same_action(other) for other in targets[1:]):
            return []
        call = next((item for item in targets if item.path in spellings), targets[0])
        # The call identifies the target. The new user message supplies its own provenance.
        if not session_id or not message_id:
            return []
        return [
            Example(
                id=f"{call.id}:correction:{message_id}",
                turn=turn,
                query=query,
                root=call.root,
                workspace=call.workspace,
                operation=call.operation,
                path=call.path,
                decision_source="user",
                kind="negative",
                session_id=session_id,
                session_only=local or (any(item.session_only for item in targets) and not shared),
                user_message_refs=(message_id,),
                context="recorded",
            )
        ]
    return []
