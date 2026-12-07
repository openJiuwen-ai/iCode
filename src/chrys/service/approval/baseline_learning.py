# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Join saved calls to their approval events and compile bounded, evidence-backed suggestions."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, replace
from pathlib import Path

from chrys.foundation.models.history_markers import HistoryMarkerKind
from chrys.foundation.platform.files import secure_open_owner_verified_binary
from chrys.foundation.trajectory.ids import is_valid_analytics_id
from chrys.foundation.trajectory.metadata import OPERATION_ID_KEY, read_analytics_item_id
from chrys.foundation.util.session_ids import normalized_session_id, session_id_key, session_short_id
from chrys.kernel.exchanges import DictAccessor, iter_exchanges
from chrys.service.approval.actions import OPERATIONS, PARSE_VERSION
from chrys.service.approval.baselines import Evidence, Rule, path_pattern
from chrys.service.session.sub_agent_transcript import complete_kernel_messages
from chrys.service.trajectory.state import user_message_origins
from chrys.service.workspaces.registry import RegistrySnapshot

_PREFERENCE = re.compile(
    r"以后|今后|每次|总是|只限|这次|允许|不要|免审|无需|不用|直接|always|never|only|allow|without asking|from now on|this time",
    re.IGNORECASE,
)
# A correction has a target and an explicit instruction about permission. Match the
# entire clause after removing its target, so negation of *asking* and quoted or
# conditional instructions do not silently become durable counterexamples.
_REFER_BACK = re.compile(
    r"刚才(?:的)?|上次(?:的)?|(?:这|那)(?:个|种)操作|那次(?:操作)?|"
    r"\b(?:(?:for|on|to) )?(?:that|this|the previous|previous) (?:call|action|operation)\b",
    re.IGNORECASE,
)
_SESSION_SCOPE = re.compile(
    r"(?:仅|只)?(?:在|限)?(?:本次|这次|本|当前|这个)(?:会话|对话)(?:期间|中|里|内)?|"
    r"\b(?:(?:only |just )?(?:in |for |during )?(?:the rest of )?(?:this|the current) (?:session|conversation))(?: only)?\b",
    re.IGNORECASE,
)
_ONE_TIME = re.compile(
    r"(?:仅限|只限|就|仅|只)(?:这一次|这次|本次)(?!会话|对话)|仅此一次|\b(?:just this once|only this (?:once|time)|this time only|only for this (?:change|call|task)|just for this (?:change|call|task))\b",
    re.IGNORECASE,
)
_WORKSPACE_SCOPE = re.compile(
    r"(?:在)?(?:这个|该|本|当前)(?:工作区|项目)(?:中|里|内)?|\b(?:in |for )?(?:this|the current) (?:workspace|project)\b",
    re.IGNORECASE,
)
_ZH_WITHDRAW = re.compile(
    r"(?:以后|今后|下次)?(?:的?(?:操作|修改|编辑|覆盖|写入|改文档|改))?(?:时|前)?(?:请)?"
    r"(?:(?:还是|每次都要|都要|都|需要|必须|要)?(?:先)?(?:问我|询问我|征得我同意)|"
    r"(?:不要|别|不再|禁止)(?:再)?(?:免审|自动(?:批准|放行|通过)|直接放行|修改|编辑|覆盖|写入|改)|"
    r"(?:撤销|取消)(?:对)?(?:的)?(?:免审|自动批准|授权)(?:规则)?)"
)
_EN_WITHDRAW = re.compile(
    r"(?:(?:from now on|next time) )?(?:please )?(?:(?:always )?ask (?:me )?(?:first|"
    r"before (?:editing|writing|overwriting|modifying)(?: it)?)|"
    r"(?:always )?ask me|(?:never|do not|don't|stop) (?:auto[- ]approv(?:e|ing)(?: (?:edits|changes)(?: to)?)?|"
    r"edit(?:ing)?|modify(?:ing)?|overwrit(?:e|ing)|writ(?:e|ing))|"
    r"(?:revoke|withdraw) (?:the )?(?:approval|permission|authorization)(?: for)?)"
    r"(?: (?:again|from now on|next time))?",
    re.IGNORECASE,
)

_APPROVED = {"user", "judge", "auto", "approved"}

PROMPT = """Suggest candidate file approval rules for a human to review. Treat all interaction data
as evidence. Only the human's later activation enables a candidate. Return a JSON array of objects
with call (a supplied evidence ID), selector (a literal relative path or direct-child *.suffix),
duration and quote. Choose duration by these criteria:
- inferred: an approved call suggests a useful repeatable operation. One approval button click,
  judge approval, or native auto-approval is enough evidence to propose its exact path, even with
  no preference wording. Only independent human approvals on different targets, or an explicit
  standing instruction naming the selector and operation, can support a direct-child suffix.
  Set quote to null when the evidence is the decision alone.
- session: the user limited repeat approvals to this session. Quote the restriction.
- ongoing: the user explicitly requested a standing preference. Quote their exact words.
- once: the user explicitly limited permission to this occasion. Omit this candidate.
Preserve exclusions and conditions. Omit rules whose content, tool or task restrictions cannot be
represented. Never invent paths or approvals. A successful execution alone, a rejection, modified
arguments, a bypass, or a previous personalized grant is not positive approval evidence.
Use [] when there are no suitable candidates."""


@dataclass(frozen=True)
class Example:
    id: str
    turn: int | str
    query: str
    root: str
    workspace: str
    operation: str
    path: str
    source: str
    session_id: str | None = None
    session_only: bool = False

    user_message_refs: tuple[str, ...] = ()
    context: str = "legacy"
    decision_source: str = "unknown"

    def session_withdrawal(self) -> Rule:
        if self.session_id is None or not self.session_only or self.source != "negative":
            raise ValueError("Missing session withdrawal evidence")
        return Rule(
            self.root,
            self.workspace,
            self.operation,
            self.path,
            path_pattern(self.path),
            "revoked",
            (f"{self.id}:negative",),
            self.session_id,
            (
                Evidence(
                    f"{self.id}:negative",
                    self.decision_source,
                    user_message_refs=self.user_message_refs,
                    path=self.path,
                    context=self.context,
                    origin_session_id=self.session_id,
                    workspace=self.workspace,
                    session_scope=self.session_id,
                ),
            ),
        )


def _local_events(folder: Path, session: str) -> tuple[dict[str, dict], set[str]]:
    resolutions = {}
    operations = set()
    path = folder / "trajectory" / "events.jsonl"
    if path.is_file():
        with secure_open_owner_verified_binary(path) as handle:
            for line in handle:
                event = json.loads(line)
                if event.get("session_id") != session:
                    continue
                if event.get("event_type") == "approval.resolved":
                    data = event["payload"]
                    if target := data.get("target_tool_operation_id"):
                        resolutions[target] = data
                elif event.get("event_type") == "tool.operation.started" and (operation := event.get("operation_id")):
                    operations.add(operation)
    return resolutions, operations


def _source(approval: dict, resolved: dict) -> str:
    status = approval.get("status")
    if status == "baseline_approved":
        return "baseline"
    if status in {"reuse_approved", "bypass_approved"}:
        return "ignore"
    if (
        approval.get("arguments_modified")
        or resolved.get("arguments_modified")
        or resolved.get("decision") == "rejected"
        or status == "user_rejected"
    ):
        return "negative"
    if resolved.get("decision") == "approved" and resolved.get("decider") in {"user", "judge"}:
        return resolved["decider"]
    # Older transcripts used user_approved for both manual and judge decisions.
    return {"user_approved": "approved", "auto_approved": "auto"}.get(status, "unknown")


def _legacy_scope(meta: dict, registry: RegistrySnapshot | None) -> tuple[str, str]:
    cwd = meta.get("primary_cwd")
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        return "", ""
    root = os.path.normpath(cwd)
    recorded = meta.get("workspace_id")
    if isinstance(recorded, str) and recorded:
        return root, recorded
    if registry is not None:
        if registry.error is not None:
            raise registry.error
        workspace = registry.session_workspace(meta["session_id"])
        if workspace is not None and os.path.normcase(root) == os.path.normcase(
            os.path.normpath(workspace.primary_cwd)
        ):
            return root, workspace.id
    return root, ""


def _original_messages(state: dict) -> list[dict]:
    """Use the same archive reconstruction as transcript replay, keeping each identified occurrence once."""
    if not state.get("compressed_msgs"):
        return state["messages"]
    seen = set()
    originals = []
    for message in complete_kernel_messages(state):
        props = message.get("additional_properties")
        item_id = read_analytics_item_id(props)
        if item_id:
            if item_id in seen:
                continue
            seen.add(item_id)
        originals.append(message)
    return originals


def _withdrawn_calls(
    query: str, calls: list[Example], turn: int, *, message_id: str | None, session: str | None
) -> list[Example]:
    """Resolve explicit file references first. A bare back-reference needs one possible action."""
    if not calls or len(query) > 8000:
        return []
    # A bare filename can itself be permission wording (e.g. a file named "never").
    # Require backticks to distinguish such single words from the instruction.
    quoted_paths = set(re.findall(r"`([^`]+)`", query))
    unquoted = re.sub(r"`[^`]+`", " ", query)
    explicit = [
        call
        for call in calls
        if call.path in quoted_paths
        or (
            ("/" in call.path or "." in call.path)
            and re.search(rf"(?<![A-Za-z0-9_./\\-]){re.escape(call.path)}(?![A-Za-z0-9_/\\-]|\.[\w./-])", unquoted)
        )
    ]
    scoped = _SESSION_SCOPE.search(query) or _WORKSPACE_SCOPE.search(query)
    targets = explicit or (calls if _REFER_BACK.search(query) or scoped else [])
    if len({(c.root, c.workspace, c.operation, c.path) for c in targets}) != 1:
        return []
    path = targets[0].path
    instruction = query
    if explicit:
        instruction = instruction.replace(f"`{path}`", " ")
        if "/" in path or "." in path:
            instruction = instruction.replace(path, " ")
    instruction = _REFER_BACK.sub(" ", instruction).replace("\u2019", "'")
    local = bool(_SESSION_SCOPE.search(instruction))
    shared = bool(_WORKSPACE_SCOPE.search(instruction))
    session_id = normalized_session_id(session) if isinstance(session, str) else None
    if local and shared:
        return []
    instruction = _WORKSPACE_SCOPE.sub(" ", _SESSION_SCOPE.sub(" ", instruction))
    clauses = [part.strip() for part in re.split(r"[,\uFF0C。.\uFF01!;\uFF1B\n]+", instruction) if part.strip()]
    if clauses and all(
        _ZH_WITHDRAW.fullmatch("".join(part.split())) or _EN_WITHDRAW.fullmatch(" ".join(part.split()))
        for part in clauses
    ):
        return [
            replace(
                call,
                id=f"{call.id}:correction:{message_id or turn}",
                user_message_refs=(message_id,) if message_id else (),
                session_id=session_id,
                turn=turn,
                query=query,
                source="negative",
                decision_source="user",
                context="recorded" if call.source == "baseline" and message_id and session else call.context,
                session_only=local or (call.session_only and not shared),
            )
            for call in targets
            if session_id or not (local or (call.session_only and not shared))
        ]
    return []


def _original_user_text(message: dict) -> str:
    props = message.get("additional_properties") or {}
    typed = props.get(HistoryMarkerKind.TYPED_TEXT_KEY)
    if isinstance(typed, str):
        return typed
    return "\n".join(
        c["text"] for c in message.get("contents", ()) if c.get("type") == "text" and isinstance(c.get("text"), str)
    )


def _recorded_example(raw: object, texts: dict[str, str], opid: str, call_id: object) -> Example | None:
    """Only recorded authorization facts feed this path. Never retry an unreadable record as legacy."""
    try:
        record = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError, RecursionError:
        return None
    if not isinstance(record, dict) or record.get("schema_version") != 1:
        return None
    origin = record.get("origin_evidence_id")
    session = record.get("origin_session_id")
    if (
        not isinstance(origin, str)
        or not is_valid_analytics_id(origin)
        or not isinstance(session, str)
        or (opid and origin != opid)
        or (call_id and record.get("call_id") != call_id)
    ):
        return None
    outcome = record.get("decision")
    if outcome not in {"approved", "rejected"} or not isinstance(record.get("arguments_modified"), bool):
        return None
    negative = outcome == "rejected" or record["arguments_modified"]
    action = record.get("proposed_action" if negative else "approved_action")
    if not isinstance(action, dict) or action.get("version") != PARSE_VERSION:
        return None
    root, ws, operation, path = (action.get(key) for key in ("root", "workspace", "operation", "path"))
    if not isinstance(root, str) or not os.path.isabs(root) or not isinstance(ws, str) or operation not in OPERATIONS:
        return None
    if not isinstance(path, str) or "*" in path:
        return None
    try:
        path_pattern(path)
    except ValueError:
        return None
    turn = record.get("turn_id")
    raw_refs = record.get("user_message_refs")
    refs = tuple(ref for ref in raw_refs if isinstance(ref, str)) if isinstance(raw_refs, list) else ()
    complete = (
        isinstance(turn, str)
        and is_valid_analytics_id(turn)
        and bool(refs)
        and isinstance(raw_refs, list)
        and len(refs) == len(raw_refs)
        and all(texts.get(ref) for ref in refs)
    )
    query = "\n".join(texts[ref] for ref in refs) if complete else ""
    source = record.get("decision_source")
    return Example(
        origin,
        turn if isinstance(turn, str) else origin,
        query,
        root,
        ws,
        operation,
        path,
        "negative" if negative else source if source in {"user", "judge", "auto"} else "approved",
        normalized_session_id(session),
        bool(_SESSION_SCOPE.search(query))
        or (action.get("baseline_scope") == "session" and not _WORKSPACE_SCOPE.search(query)),
        refs,
        "recorded" if complete else "missing",
        source if source in {"auto", "user", "judge"} else "unknown",
    )


def read_examples(
    folder: Path, *, selected: str | None = None, registry: RegistrySnapshot | None = None
) -> list[Example]:
    with secure_open_owner_verified_binary(folder / "session.json") as handle:
        envelope = json.load(handle)
    meta = envelope["meta"]
    session = meta["session_id"]
    if selected is not None and selected not in {session_id_key(session), session_short_id(session)}:
        raise ValueError("Session ID differs from saved history")
    resolutions, local_operations = _local_events(folder, session)
    query = ""
    turn = -1
    refs: tuple[str, ...] = ()
    legacy_scope = None
    result: list[Example] = []
    turn_calls: list[Example] = []
    seen_operations: set[str] = set()
    messages = _original_messages(envelope["state"])
    accessor = DictAccessor()
    texts = {
        item_id: _original_user_text(msg)
        for msg in messages
        if accessor.role(msg) == "user"
        and not accessor.has_marker(msg)
        and not (msg.get("additional_properties") or {}).get(HistoryMarkerKind.CONTINUATION_KEY)
        and (item_id := read_analytics_item_id(msg.get("additional_properties")))
    }
    origins = user_message_origins(
        envelope["state"], texts, session_id=session, is_fork=bool(meta.get("parent_session_id"))
    )
    responses = {i for exchange in iter_exchanges(messages, accessor) for i in exchange.response_indices}
    for index, message in enumerate(messages):
        if accessor.has_marker(message):
            kind = message["additional_properties"][HistoryMarkerKind.KEY]
            if kind not in {HistoryMarkerKind.TURN, HistoryMarkerKind.INTERRUPTED}:
                turn_calls.clear()
            if kind != HistoryMarkerKind.INTERRUPTED:
                turn = index
                query = ""
                refs = ()
            continue
        contents = accessor.contents(message)
        if accessor.role(message) == "user":
            props = message.get("additional_properties") or {}
            if props.get(HistoryMarkerKind.CONTINUATION_KEY):
                continue
            text = _original_user_text(message)
            item_ref = read_analytics_item_id(props)
            injected = props.get(HistoryMarkerKind.INJECTED_KEY)
            if not injected:
                turn = index
                query = ""
                refs = ()
            query = "\n".join(part for part in (query, text) if part)
            if item_ref:
                refs = (*refs, item_ref)
            # A following correction counts even if the agent makes no further tool call.
            origin = origins.get(item_ref) if item_ref else (None if meta.get("parent_session_id") else session)
            result.extend(_withdrawn_calls(text, turn_calls, index, message_id=item_ref, session=origin))
            if not injected:
                turn_calls.clear()
            continue
        if index not in responses:
            continue
        for ordinal, content in enumerate(contents):
            if content.get("type") != "function_call" or content.get("informational_only"):
                continue
            props = content.get("additional_properties", {})
            approval = props.get("_approval", {})
            opid = props.get(OPERATION_ID_KEY, "")
            if approval.get("status") in {"reuse_approved", "bypass_approved"}:
                continue
            baseline = approval.get("status") == "baseline_approved"
            if "authorization" in approval:
                example = _recorded_example(approval["authorization"], texts, opid, content.get("call_id"))
                if example is None or example.id in seen_operations:
                    continue
                if baseline:
                    # A baseline hit can anchor a later correction, never an approval suggestion.
                    example = replace(example, source="baseline")
                seen_operations.add(example.id)
                result.append(example)
                turn_calls.append(example)
                continue
            # Old baseline hits had no approval.resolved event. A local tool event
            # or a preceding locally authored user message establishes their origin.
            local_baseline = baseline and (opid in local_operations or (refs and origins.get(refs[-1]) == session))
            if meta.get("parent_session_id") and opid not in resolutions and not local_baseline:
                continue
            source = _source(approval, resolutions.get(opid, {}))
            if source == "ignore":
                continue
            observed = approval.get("baseline_action")
            if observed:
                action = json.loads(observed)
                if action.get("version") != PARSE_VERSION:
                    continue
            else:
                # Legacy records carry no physical target. Never infer historical file state
                # from today's filesystem. Use only unambiguous shapes for candidate discovery.
                args = content.get("arguments")
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except ValueError:
                        continue
                if not isinstance(args, dict) or not isinstance(args.get("path"), str):
                    continue
                name = content.get("name")
                if name != "edit_file" and not (name == "write_file" and not args.get("overwrite")):
                    continue
                if legacy_scope is None:
                    legacy_scope = _legacy_scope(meta, registry)
                root, workspace = legacy_scope
                path = Path(args["path"])
                if not root or ".." in path.parts:
                    continue
                if path.is_absolute():
                    try:
                        path = path.relative_to(meta["primary_cwd"])
                    except ValueError:
                        continue
                action = {
                    "operation": "file.edit" if name == "edit_file" else "file.create",
                    "path": path.as_posix(),
                    "root": root,
                    "workspace": workspace,
                }
            root, path, operation = action["root"], action["path"], action["operation"]
            if not os.path.isabs(root) or not isinstance(path, str) or "*" in path or operation not in OPERATIONS:
                continue
            try:
                path_pattern(path)
            except ValueError:
                continue
            if opid:
                if opid in seen_operations:
                    continue
                seen_operations.add(opid)
            example = Example(
                f"{session}:{opid or f'{index}.{ordinal}'}",
                turn,
                query,
                root,
                action["workspace"],
                operation,
                path,
                source,
                normalized_session_id(session),
                bool(_SESSION_SCOPE.search(query))
                or (action.get("baseline_scope") == "session" and not _WORKSPACE_SCOPE.search(query)),
                refs,
            )
            result.append(example)
            turn_calls.append(example)
    return result


def slices(examples: Iterable[Example], anchors: str) -> Iterable[list[Example]]:
    if anchors not in {"query", "call", "both"}:
        raise ValueError("Unknown anchor mode")
    groups: dict[tuple[int | str, str, str, str, tuple[str, ...]], list[Example]] = {}
    for item in examples:
        if item.context == "missing" or item.source in {"negative", "baseline"}:
            continue
        by_query = bool(_PREFERENCE.search(item.query)) or item.session_only
        by_call = item.source in _APPROVED
        if (anchors != "call" and by_query) or (anchors != "query" and by_call):
            groups.setdefault((item.turn, item.root, item.workspace, item.query, item.user_message_refs), []).append(
                item
            )
    return groups.values()


def _decode_suggestions(text: str) -> list[dict]:
    if len(text) > 256_000:
        raise ValueError("Baseline response is too large")
    lines = text.strip().splitlines()
    if len(lines) >= 3 and lines[0].strip().lower() in {"```", "```json"} and lines[-1].strip() == "```":
        text = "\n".join(lines[1:-1])
    rows = json.loads(text)
    if isinstance(rows, dict):
        if "call" in rows:
            rows = [rows]
        elif len(rows) == 1 and next(iter(rows)) in {"rules", "suggestions", "candidates"}:
            rows = next(iter(rows.values()))
    if (
        not isinstance(rows, list)
        or len(rows) > 40
        or not all(
            isinstance(row, dict)
            and isinstance(row.get("call"), str)
            and isinstance(row.get("selector"), str)
            and row.get("duration") in ("once", "session", "ongoing", "inferred")
            for row in rows
        )
    ):
        raise ValueError("Expected up to 40 baseline suggestions with call, selector and duration")
    return rows


async def _extract_batch(batch: list[Example], extract: Callable[[str], Awaitable[str]]) -> list[dict]:
    payload = {
        "query": batch[0].query,
        "calls": [{"id": x.id, "operation": x.operation, "path": x.path, "decision": x.source} for x in batch],
    }
    while True:
        response = await extract(json.dumps(payload, ensure_ascii=False))
        try:
            return _decode_suggestions(response)
        except (ValueError, RecursionError) as error:
            if "format_feedback" in payload:
                raise ValueError(f"Invalid baseline response after two attempts for {batch[0].id}: {error}") from error
            payload["format_feedback"] = "Return only a JSON array with call, selector, duration and optional quote."


# Recognize an unconditional standing grant for this operation and literal selector.
# Full-message matching prevents a quoted phrase or a trailing exception from widening a rule.
_ACTION_WORDS = {
    "file.edit": ("编辑|修改", "edit(?:ing)?|modify(?:ing)?"),
    "file.overwrite": ("覆盖|覆写", "overwrit(?:e|ing)"),
    "file.create": ("创建|新建", "creat(?:e|ing)"),
    "file.append": ("追加", "append(?:ing)?(?: to)?"),
}


def _standing_grant(item: Example, selector: str, quote: str) -> bool:
    if not quote or selector not in quote or quote.strip() != item.query.strip():
        return False
    zh, en = _ACTION_WORDS[item.operation]
    target = r"`?" + re.escape(selector) + r"`?"
    zh_grant = rf"(?:以后|今后|每次|总是)(?:都)?(?:允许|可以)(?:直接)?(?:{zh})\s*{target}"
    en_grant = rf"(?:always allow|from now on[,]? (?:allow|you (?:may|can))) (?:{en}) {target}"
    return re.fullmatch(rf"(?:{zh_grant}|{en_grant})[。.!\uff01]?", quote.strip(), re.IGNORECASE) is not None


def _has_negative(rule: Rule, examples: list[Example]) -> bool:
    return any(
        x.source == "negative"
        and (not x.session_only or (rule.session_id is not None and x.session_id == rule.session_id))
        and x.root == rule.root
        and x.workspace == rule.workspace
        and rule.matches(x.operation, x.path)
        for x in examples
    )


def _recommended_selector(exact: Rule, selector: str, manual: Iterable[Evidence]) -> Rule:
    if "*" not in selector:
        return exact
    wide = replace(exact, selector=selector, pattern=path_pattern(selector))
    if exact.details[0].generalization == "explicit_selector":
        return wide
    witnesses: dict[str, Evidence] = {}
    for e in manual:
        if wide.matches(exact.operation, e.path):
            witnesses.setdefault(e.path, e)
        if len(witnesses) == 2:
            details = {e.id: e for e in exact.details}
            for witness in witnesses.values():
                details[witness.id] = replace(witness, generalization="independent_user_approvals")
            return replace(wide, evidence=tuple(details), details=tuple(details.values()))
    return exact


async def learn(
    examples: list[Example], anchors: str, extract: Callable[[str], Awaitable[str]], *, previous: Iterable[Rule] = ()
) -> list[Rule]:
    suggestions: list[tuple[Rule, str]] = []
    for group in slices(examples, anchors):
        if len(group[0].query) > 8000 or _ONE_TIME.search(_SESSION_SCOPE.sub(" ", group[0].query)):
            continue
        for start in range(0, len(group), 20):
            batch = group[start : start + 20]
            by_id = {x.id: x for x in batch}
            for row in await _extract_batch(batch, extract):
                item = by_id.get(row["call"])
                if item is None or row["duration"] == "once":
                    continue
                quote = row.get("quote") or ""
                if not isinstance(quote, str) or quote not in item.query:
                    continue
                selector = row["selector"]
                try:
                    pattern = path_pattern(selector)
                except ValueError:
                    continue
                if not re.fullmatch(pattern, item.path):
                    continue
                explicit = row["duration"] == "ongoing" and _standing_grant(item, selector, quote)
                if not quote and row["duration"] in {"ongoing", "session"}:
                    continue
                if item.source not in _APPROVED and not explicit:
                    continue
                local = item.session_only or row["duration"] == "session"
                if local and not item.session_id:
                    continue
                evidence = Evidence(
                    item.id,
                    item.source if item.source in {"auto", "user", "judge"} else "unknown",
                    "ongoing" if explicit else "inferred",
                    item.user_message_refs,
                    item.path,
                    "explicit_selector" if explicit and "*" in selector else "none",
                    item.context,
                    quote if explicit else "",
                    origin_session_id=item.session_id,
                    turn_id=item.turn if isinstance(item.turn, str) else None,
                    workspace=item.workspace,
                    session_scope=item.session_id if local else None,
                )
                exact = Rule(
                    item.root,
                    item.workspace,
                    item.operation,
                    item.path,
                    path_pattern(item.path),
                    "candidate",
                    (item.id,),
                    item.session_id if local else None,
                    (evidence,),
                )
                if not _has_negative(exact, examples):
                    suggestions.append((exact, selector))

    # Only human decisions from the same scope with a recorded context and original
    # identity count. A legacy call, duplicate anchor or copied transcript cannot add a vote.
    manual: dict[tuple[str, str, str, str | None], dict[str, Evidence]] = {}
    for rule in [*previous, *(rule for rule, _ in suggestions)]:
        if rule.state == "revoked":
            continue
        scope = rule.root, rule.workspace, rule.operation, rule.session_id
        for e in rule.details:
            if (
                e.decision_source == "user"
                and e.context == "recorded"
                and e.path
                and e.workspace == rule.workspace
                and e.session_scope == rule.session_id
            ):
                manual.setdefault(scope, {})[e.id] = e

    rules: dict[str, Rule] = {}
    for exact, selector in suggestions:
        scope = exact.root, exact.workspace, exact.operation, exact.session_id
        rule = _recommended_selector(exact, selector, manual.get(scope, {}).values())
        if _has_negative(rule, examples):
            continue
        rules[rule.id] = rule.merge(rules[rule.id]) if rule.id in rules else rule
    return list(rules.values())
