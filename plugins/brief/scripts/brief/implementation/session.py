"""Task maintenance, bounded Briefs and session recovery, independent of the host."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import Mapping
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
from functools import wraps
from pathlib import Path

from .briefing.evidence import render_previously_read
from .briefing.failures import review_state
from .briefing.freshness import evidence_status
from .briefing.notifications import BriefNotifications
from .briefing.policy import DeliveryFacts, should_deliver, weak_requirements
from .briefing.render import (
    CANONICAL_DETAIL_ENTRY,
    _coverage_marker,
    attention_lines,
    render_active_brief,
    tension_lines,
)
from .claims.inspection import ClaimInspector
from .claims.maintenance import ClaimMaintenance, closing_has_work
from .claims.models import RequirementCoverage, evidence_id, statement_excerpt
from .claims.store import ClaimDelta, ClaimStore
from .conversation.statements import StatementBuffer
from .events import BriefUpdated, ClaimsUpdated, EvidenceUpdated, GoalUpdated, MaintenanceStatusUpdated
from .evidence.actions import (
    _command_basename,
    _shell_stages,
    _test_invocations,
    _unwrap_command_argv,
    extract_files,
    pipefail_test_stage,
    test_output_is_attributable,
)
from .evidence.models import is_passing_test
from .evidence.observation import ToolObservation, record_observation
from .evidence.tracker import EvidenceTracker
from .gate.maintenance import MaintenanceStatus, MaintenanceTriggerConfig, MaintenanceTriggerState
from .model_calls.policy import CallSettings, ModelCallError, safe_failure, structured_call
from .review import REVIEW_PROMPT, REVIEW_SCHEMA, claim_sources, parse_assessments, review_change_context
from .state import STATE_KEY, decode_state
from .task_contract.extraction import extract_issue_structure, generate_issue_layer, requirement_entries, reviewable
from .task_contract.tracker import GoalTracker

logger = logging.getLogger(__name__)
# Tests and errors coalesce over this many evidence steps, the same as other evidence:
# with 8, a run that tests often maintained and delivered a Brief every 8 steps. With 3,
# 0.2.20 iCode trials ran one maintenance per 4-6 tool steps and produced 125-425 claims each.
_URGENT_STEPS = 24


REVIEW_GUIDANCE = (
    "Compare the current implementation and Claims with the original requirements. "
    "Focus on unfinished work and use the suggested next steps only where needed."
)
REVIEW_GUIDANCE_AGAIN = "As in your first review of this turn."
_ASSESS_TIMEOUT_SECONDS = 90
_TESTS_SHOWN = 60
# A passed test as the common runners print it: jest/mocha/vitest, pytest -v, go test -v, cargo test and unittest -v.
# The indentation and the trailing blanks stay on the test's own line ([^\S\n] is whitespace other than a newline):
# with \s a run of blank lines is scanned again from each of its lines, which takes quadratic time.
_PASSED_TEST_RE = re.compile(
    r"(?m)^[^\S\n]*(?:[✓✔√]\s+(.+?)(?:\s+\(\d[\d.]*\s*m?s\))?|(\S+)\s+PASSED\b.*|--- PASS: (\S+).*"
    r"|(?:test )?(\S+)(?: \(.*\))? \.\.\. ok)[^\S\n]*$"
)
# A test as Python, Go and JavaScript/TypeScript test files define it.
_DEFINED_TEST_RE = re.compile(
    r"""(?m)^[^\S\n]*(?:(?:async\s+)?def\s+(test_\w+)|func\s+(Test\w+)\(|(?:it|test)(?:\.\w+)*\(\s*(['"`])(.+?)\3)"""
)


# A reporter's line for a whole test file ("✓ src/total.test.ts (37 tests) 44ms"): it passed, and it names no test.
_FILE_SUMMARY_RE = re.compile(r"(?:^|\s)(\S+\.[cm]?[jt]sx?)\s+\((\d+) tests?( \|[^)]*)?\)(?:\s+\d[\d.]*\s*m?s)?$")
# The project and file a verbose reporter puts before each title ("|chromium| a.spec.ts > suite > title").
_TITLE_PREFIX_RE = re.compile(r"^(?:\|[^|]+\|\s+)?\S+\.[cm]?[jt]sx?\s+>\s+")
# What narrows a run to some of its tests. ``python -m <module>`` starts a program (the runner itself, or
# ``py_compile`` before it in the same command) and is no marker filter.
_SELECTION_RE = re.compile(r"(?:^|\s)(?:-[tkm]|--(?:testNamePattern|test-name-pattern|grep|filter))(?:[=\s]|$)")
_MODULE_RUN_RE = re.compile(r"\bpython[\d.]*\s+-m\s+")
_PYTEST_ID_RE = re.compile(r"""(?:^|[\s'"])([^\s'"]+\.py::[^\s'"|;&)]+)""")
_TEST_FILES_READ = 200


def _test_names(pattern, text) -> list[str]:
    """Distinct test names a runner's output or a test file shows, in order."""
    names = (_TITLE_PREFIX_RE.sub("", " ".join(found[found.lastindex].split())) for found in pattern.finditer(text))
    return list(dict.fromkeys(name[:120] for name in names if not _FILE_SUMMARY_RE.search(name)))


def _run_files(root: str, command: str, files, working_dir: str = "") -> tuple[str | None, list[str]]:
    """Resolve runner targets from the tool's actual cwd, then any leading directory changes."""
    if not root:
        return None, []
    base = Path(root).resolve()
    directory = (base / working_dir).resolve()
    while step := re.match(r"\s*cd\s+(\S+)\s*&&\s*", command):
        command = command[step.end() :]
        directory = (directory / step[1].strip("'\"")).resolve()
    if not directory.is_relative_to(base) or re.search(r"(?:^|[;&|(\n])\s*cd\s", command):
        return None, []
    paths = []
    for name in files:
        path = (directory / name).resolve()
        if path.is_relative_to(base) and path.is_file():
            paths.append(path.relative_to(base).as_posix())
    return "" if directory == base else directory.relative_to(base).as_posix(), paths


def _summary_tests(root: str, directory: str, output: str, first=(), changed=()) -> tuple[list[str], list[str]]:
    """Source definitions in files named in the runner summary, for lookup only.

    A file counts only when it defines exactly that many tests, so a skipped, generated or renamed
    test leaves the file out, as does an edit after the run. Files in ``first`` are read first.
    """
    passed = {}
    for line in output.splitlines():
        found = re.match(r"[^\S\n]*[✓✔√]\s", line) and _FILE_SUMMARY_RE.search(line.strip())
        if found and not found[3]:
            passed[(Path(directory) / found[1]).as_posix()] = int(found[2])
    files, names = [], []
    for path in sorted(passed, key=lambda name: name not in first)[:_TEST_FILES_READ]:
        defined = [] if path in changed else _defined_tests(root, [path])
        if len(defined) == passed[path]:
            files.append(path)
            names += defined
    return files, list(dict.fromkeys(names))


def _go_package_tests(root: str, directory: str, command: str, output: str, changed=()) -> tuple[list[str], list[str]]:
    """Candidate definitions in local Go packages whose output names no cases.

    Without ``-v`` it prints one ``ok`` line per package. Look for ``Test`` functions in those
    packages' ``_test.go`` files, narrowed by ``-run``. Anything else gives nothing: an import-path
    target, ``-skip``, a file list, a pattern Python cannot read, or a package that ran no test.
    Files in ``changed`` were edited after the run and are left out.
    """
    if not root or not re.search(r"(?m)^ok\s", output) or "[no tests to run]" in output:
        return [], []
    base, files, names = Path(root).resolve(), [], []
    for line in command.splitlines():
        for stage in _shell_stages(line, allow_pipes=True):
            argv = _unwrap_command_argv(stage)
            if len(argv) < 2 or _command_basename(argv[0]) != "go" or argv[1] != "test":
                continue
            pattern, bare, tokens = "", [], iter(argv[2:])
            for token in tokens:
                if set(token) <= {"<", ">"}:  # a redirection: its descriptor and its target are no arguments
                    if bare and bare[-1].isdigit():
                        bare.pop()
                    next(tokens, None)
                elif re.match(r"--?run=", token):
                    pattern = token.split("=", 1)[1]
                elif token in {"-run", "--run"}:
                    pattern = next(tokens, "")
                elif re.match(r"--?skip\b", token) or token.endswith(".go"):
                    return [], []
                elif not token.startswith("-"):
                    bare.append(token)
            targets = [token for token in bare if token == "." or token.startswith("./")]
            if not bare:
                targets = ["."]  # the package of the directory it ran in
            try:
                # Only the first element of the pattern selects top-level tests; the rest selects their subtests.
                wanted = re.compile(pattern.split("/")[0])
            except re.error:
                return [], []
            if not targets:
                return [], []
            found = []
            for target in targets:
                recursive = target.endswith("/...")
                package = (base / directory / (target[:-4] if recursive else target)).resolve()
                if not package.is_relative_to(base) or not package.is_dir():
                    return [], []
                for path in sorted(package.rglob("*_test.go") if recursive else package.glob("*_test.go")):
                    relative = path.relative_to(base)
                    if not {"vendor", "testdata"}.intersection(relative.parts):
                        found.append(relative.as_posix())
            for path in [path for path in dict.fromkeys(found) if path not in changed][:_TEST_FILES_READ]:
                ran = [name for name in _defined_tests(root, [path]) if name != "TestMain" and wanted.search(name)]
                if ran:
                    files.append(path)
                    names += ran
    return list(dict.fromkeys(files)), list(dict.fromkeys(names))


def _defined_tests(root: str, files) -> list[str]:
    """Names of the tests defined in these files of the repository; nothing outside it is read."""
    names: list[str] = []
    base = Path(root).resolve() if root else None
    for name in files if base else ():
        path = (base / name).resolve()
        try:
            if path.is_relative_to(base) and path.is_file():
                with path.open(encoding="utf-8", errors="replace") as stream:
                    names += _test_names(_DEFINED_TEST_RE, stream.read(200_000))
        except OSError:
            continue
    return list(dict.fromkeys(names))


def _test_sources(root, files, names, requirements, *, limit=8):
    """Bounded context for interpreting self-authored test names, never independent execution evidence."""
    if not root or not files or not names:
        return {}
    base = Path(root).resolve()
    candidates = {}
    for name in dict.fromkeys(files):
        path = (base / name).resolve()
        if not path.is_relative_to(base) or not re.search(r"test|spec", path.name, re.IGNORECASE):
            continue
        try:
            if not path.is_file():
                continue
            with path.open(encoding="utf-8", errors="replace") as stream:
                source = stream.read(200_000)
        except OSError:
            continue
        found = list(_DEFINED_TEST_RE.finditer(source))
        for index, match in enumerate(found):
            title = " ".join(match[match.lastindex].split())[:120]
            if title in names:
                end = found[index + 1].start() if index + 1 < len(found) else len(source)
                body = source[match.start() : end].strip()
                if len(body) > 1250:
                    # Long fixture setup often pushes the decisive assertions to the end.
                    body = "\n".join(
                        line.strip()
                        for line in body.splitlines()
                        if line.strip() and not line.lstrip().startswith("//")
                    )
                    if len(body) > 1250:
                        body = body[:485] + "\n[... omitted ...]\n" + body[-745:]
                candidates[title] = body

    def tokens(text):
        return {
            s[:5]
            for s in re.findall(r"[a-z]{4,}", text.lower())
            if s not in {"with", "that", "when", "should", "test", "must", "from"}
        }

    selected = {}
    ranked_matches = []
    # Share the excerpt budget across requirements.
    for requirement in requirements:
        terms = tokens(requirement)
        negative = re.search(r"\b(?:uncalled|untouched|unchanged|never|not)\b", requirement, re.IGNORECASE)

        def relevance(title, terms=terms, negative=negative):
            overlap = len(tokens(title) & terms)
            # Order excerpts for comparison only. Negation is not a passing observation.
            contrast = negative and re.search(r"\b(?:not|never|untouched|unchanged)\b", title, re.IGNORECASE)
            # Generic negation plus one common verb must not hide a matching actor or subject.
            return overlap, bool(contrast and overlap)

        ranked = sorted(candidates, key=relevance, reverse=True)
        matches = [title for title in ranked[:3] if terms & tokens(title)]
        ranked_matches.append(matches)
    for rank in range(3):
        for matches in ranked_matches:
            if rank < len(matches):
                title = matches[rank]
                selected[title] = candidates[title]
                if len(selected) == limit:
                    return selected
    if limit > 8:
        for title, body in candidates.items():
            if len(selected) >= limit:
                break
            selected[title] = body
    return selected


def _marker(coverage) -> str:
    """The Brief's own ! or ? for a requirement; empty when it carries no marker."""
    return _coverage_marker(coverage or RequirementCoverage()).strip()


def _review_unverified(snapshot, requirements, limit=8, explanations=None, checks=None, unchanged=False):
    """Group the reviewer's own explanations and next steps, preserving requirement order within each status."""
    groups = {}
    state = snapshot.state
    for identity, _ in requirements:
        marker = _marker(state.requirement_coverage.get(identity))
        if not marker:
            continue
        row = state.requirement_status.get(identity)
        current = row if row and not row.expired else None
        why = (explanations or {}).get(identity) or (current.why if current else "Awaiting assessment.")
        check = (checks or {}).get(identity) or (current.guidance if current else "")
        groups.setdefault((marker, why, check), []).append(identity)
    if not groups:
        return {}
    shown = sorted(groups, key=lambda key: key[0] == "?")[:limit]
    if unchanged:
        instructions = (
            "The same items were open at your previous review_brief() call: the checks since then did "
            "not settle them. Do not call review_brief() again for them. In the final answer, state "
            "each ID below and what remains unresolved. A marker is not proof of a defect, and this review "
            "does not block submission."
        )
    else:
        instructions = (
            "For each open item, why explains the gap and check suggests the next step. "
            "Address the missing work or report what remains uncertain. Review again only after relevant changes."
        )
    return {
        "instructions": instructions,
        "groups": [{"items": groups[key], "marker": key[0], "why": key[1], "check": key[2]} for key in shown],
        "omitted_items": sum(len(ids) for key, ids in groups.items() if key not in shown),
    }


def _session_activity(method):
    @wraps(method)
    async def tracked(self, *args, **kwargs):
        async with self.activity():
            return await method(self, *args, **kwargs)

    return tracked


class BriefSession:
    def __init__(
        self,
        *,
        artifacts,
        events,
        model,
        session_id=None,
        directory=None,
        repo_path=lambda: "",
        brief_budget_chars=None,
        maintenance_config=None,
        maintenance_interval=24,
        call_settings=None,
        detail_entry=CANONICAL_DETAIL_ENTRY,
        detail_renderer=None,
        task_reference_context=lambda task: "",
        observations_pending=lambda: False,
        workspace_evidence_pending=lambda session: False,
    ):
        self._task_reference_context = task_reference_context
        self._observations_pending = observations_pending
        self._workspace_evidence_pending = workspace_evidence_pending
        self._artifacts = artifacts
        self._tasks = set()
        self._setup_lock = asyncio.Lock()
        self._observation_lock = asyncio.Lock()
        self._maintenance_lock = asyncio.Lock()
        self._maintenance_running = False
        self._maintenance_reason = ""
        self._maintenance_error = ""
        self.assessment_error = ""  # why the latest requirement assessment call failed, if it did
        self.failed_assessment_ids: tuple[str, ...] = ()
        self._assessment_errors: dict[str, str] = {}
        self._maintenance_config = maintenance_config or MaintenanceTriggerConfig()
        self._maintenance_interval = maintenance_interval
        self._call_settings = call_settings or CallSettings()
        self._manual = False
        self.last_searches: tuple[str, ...] = ()  # how the latest inspect matched each question
        self.statements = StatementBuffer()
        self.user_inputs = StatementBuffer()
        self.notifications = BriefNotifications()
        self._extracted_input = None
        self._pending_contract = ""
        self._pending_messages = ()
        self.contract_error = ""
        self._events, self._model, self._session_id = events, model, session_id
        self._directory, self._repo_path = directory, repo_path
        self._brief_budget_chars = brief_budget_chars
        # How this host reaches the read-only detail query. The Brief points at
        # it, so a host that cannot execute the canonical tool must say so here.
        self._detail_entry = detail_entry
        self._detail_renderer = detail_renderer
        self.goals = GoalTracker()
        self.evidence = EvidenceTracker(artifacts=artifacts)
        self.claims = ClaimStore(artifacts=artifacts)
        self.claims.reassess_reruns = self._assess_reruns
        self.evidence.set_session_dir(directory)
        self.claims.set_session_dir(directory)
        self._trigger = MaintenanceTriggerState(
            self._maintenance_config, min_steps=maintenance_interval, urgent_steps=_URGENT_STEPS
        )
        self._runner = ClaimMaintenance(
            event_bus=events,
            store=self.claims,
            evidence_tracker=self.evidence,
            goal_tracker=self.goals,
            session_id=session_id,
            brief_budget_chars=brief_budget_chars,
            call_settings=self._call_settings,
        )

    @asynccontextmanager
    async def activity(self):
        """Include a host tool invocation in transition/fork synchronization."""
        task = asyncio.current_task()
        nested = task in self._tasks
        self._tasks.add(task)
        try:
            yield
        finally:
            if not nested:
                self._tasks.discard(task)

    def bind_directory(self, directory):
        self._directory = directory
        self.evidence.set_session_dir(directory)
        self.claims.set_session_dir(directory)

    @_session_activity
    async def observe(self, observation: ToolObservation, *, schedule_maintenance: bool = True):
        """Interpret actual execution, append evidence, then apply maintenance policy.

        Interval counts recorded evidence sequences across all workers. Per-tool
        invocation steps are provenance only; model requests don't advance it.

        ``schedule_maintenance=False`` records without starting a model call, for a
        host whose turn is already ending: nothing would read the result. The
        window still advances and pending work stays pending, so if the run does
        continue, the ordinary policy triggers as usual.
        """
        async with self._observation_lock:
            items = await record_observation(self.evidence, observation)
            await self._events.publish(EvidenceUpdated(items=items, session_id=self._session_id))
            await self.evidence_recorded(items, schedule_maintenance=schedule_maintenance)
            return items[-1]

    async def evidence_recorded(self, items, *, schedule_maintenance: bool = True):
        """Apply policy to a ledger snapshot; repeated/out-of-order notifications are no-ops."""
        decision = self._trigger.observe_pending(items)
        if decision.trigger and schedule_maintenance:
            self._maintenance_reason = decision.reason
            newest = max(items, key=lambda item: item.sequence)
            await self._on_evidence(newest, newest.sequence)
        else:
            await self.publish_maintenance_status()
        self._prepare_delivery()

    def _prepare_delivery(self, *, maintained=False):
        self.notifications.update(
            self._current_claims(),
            requirement_entries(self.goals.snapshot()),
            step=max((item.sequence for item in self.evidence.snapshot()), default=0),
            text=self.brief_for_request(),
            maintained=maintained,
        )

    def delivery_intent(self):
        """Read the last triggered intent. Rendering alone never creates one.

        Hosts retain/deduplicate this identity in the active persisted branch;
        an unsent intent remains recoverable after a checkpoint or interruption.
        """
        return self.notifications.serialize()["intent"]

    async def _on_evidence(self, record, step):
        await self.maintain(phase=record.phase)

    async def maintain(self, **kwargs):
        """Propose, validate and commit Claims as one coordinated operation."""
        await self._maintain(**kwargs)
        return self._brief()

    def record_assistant_reply(self, *, message_id, text, order, tool_call_ids=(), status="complete"):
        """Capture a finalized host reply, without advancing Evidence or scheduling.

        The host excludes its own injected/maintenance messages. The anchor is
        provenance (observations available at capture), never proof of the text.
        """
        return self.statements.record(
            message_id=message_id,
            text=text,
            order=order,
            tool_call_ids=tool_call_ids,
            status=status,
            evidence_anchor=max((item.sequence for item in self.evidence.snapshot()), default=0),
        )

    def record_user_input(self, *, message_id, text, order):
        """Make a follow-up visible to maintenance without replacing the task.

        Goal/R/K reconstruction remains the explicit start(revise=True) API;
        a question is not automatically a request to clear the task contract.
        """
        return self.user_inputs.record(
            message_id=message_id,
            text=text,
            order=order,
            source="user",
            evidence_anchor=max((item.sequence for item in self.evidence.snapshot()), default=0),
        )

    @_session_activity
    async def request_maintenance(self, *, defer=False):
        self._manual = True
        await self.publish_maintenance_status()
        if not defer:
            self._manual = False
            await self.maintain(drain_conversation=True)

    async def prepare_request(self, task="", *, recipient="model", phase=""):
        """Handle explicit pending work, then independently decide Brief delivery."""
        if task and not self.goals.snapshot().description:
            await self.start(task)
        if self._manual:
            self._manual = False
            await self.maintain(drain_conversation=True)
        return self.brief_for_request(recipient=recipient, phase=phase)

    def delivery_facts(self) -> DeliveryFacts:
        """Report what the ledger says, so a host can decide whether to remind.

        Existing readers are not this signal: ``brief_for_request()`` only reads,
        ``should_deliver()`` only checks whether a task and recipient exist, and
        ``BriefUpdated`` also fires for ordinary refreshes.
        """
        snapshot = self._current_claims()
        evidence = self.evidence.snapshot()
        latest = max((item.sequence for item in evidence), default=0)
        overdue = weak_requirements(snapshot, requirement_entries(self.goals.snapshot()), current_step=latest)
        return DeliveryFacts(
            revision=snapshot.state.revision,
            maintenance_ok=snapshot.state.last_maintenance_ok and not self._maintenance_error,
            pending_evidence=max(0, latest - snapshot.state.processed_evidence_seq),
            degraded=snapshot.state.maintenance_degraded_after_step is not None,
            escalations=tuple((identifier, severity) for _age, identifier, severity, _text in overdue),
        )

    def brief_for_request(self, *, recipient="model", phase=""):
        """Read existing context without triggering a model call or changing state."""
        if should_deliver(bool(self.goals.snapshot().description), recipient):
            return self._brief(phase)
        return ""

    async def delegation_completed(self, output, *, phase=""):
        if self._maintenance_config.on_phase_end:
            # A worker report is explicitly an agent statement, never tool Evidence.
            await self.maintain(phase=phase, output=output, stage_end=True)

    @_session_activity
    async def record_agent_statement(self, identity: str, text: str, *, phase: str = "", step: int = 0) -> None:
        """Record visible assistant text with a stable host message identity."""
        if text.strip():
            self.record_assistant_reply(message_id=identity, text=text, order=step)

    @property
    def pending_statement_chars(self) -> int:
        return sum(len(item["text"]) - item["offset"] for item in self.statements.pending)

    def final_review(self) -> tuple[str, ...]:
        """Items worth one last look before an answer is final, from the ledger only.

        Unresolved conflicts and all currently weak coverage, including unassessed
        requirements and recent changes. No model is called and no Evidence is
        added: committed claims are checked against recorded pending mutations
        without consuming that window. Weak coverage means the evidence is thin,
        never that the code is wrong.
        """
        evidence = self.evidence.snapshot()
        snapshot = self._current_claims()
        active = {item.id: item for item in snapshot.claims if item.id in snapshot.state.active_ids}
        lines = [
            *tension_lines(active, snapshot.conflict_notes, unresolved_only=True),
            *attention_lines(
                snapshot,
                requirement_entries(self.goals.snapshot()),
                current_step=max((item.sequence for item in evidence), default=0),
                minimum_age=0,
            ),
        ]
        return tuple(lines)

    def review_requirements(self) -> dict:
        """Full contract/claim comparison, on request through inspection; not a verdict.

        Include strong links too: relevance and passing tests do not demonstrate
        every clause. This view adds no model call or new evidence.
        """
        snapshot = self._current_claims()
        active = {item.id: item for item in snapshot.claims if item.id in snapshot.state.active_ids}
        used = set()
        requirements = []
        for identity, content in requirement_entries(self.goals.snapshot()):
            coverage = snapshot.state.requirement_coverage.get(identity)
            refs = [ref for ref in coverage.claim_ids if ref in active] if coverage else []
            used.update(refs)
            row = {"id": identity, "requirement": content, "claim_ids": refs}
            if coverage and coverage.expired_ids:
                # Stale Claims this requirement lost; a fresh check makes a new Claim.
                row["expired_claim_ids"] = list(coverage.expired_ids)
            requirements.append(row)
        return {
            "requirements": requirements,
            "comparison_history": [
                {
                    "requirement_id": c.requirement_id,
                    "claim_id": c.claim_id,
                    "items": c.items,
                    "checked_sequence": c.checked_sequence,
                    "resolutions": c.resolutions,
                    "questions": c.questions,
                    "question_sequences": c.question_sequences,
                    "question_resolutions": c.question_resolutions,
                }
                for c in snapshot.state.requirement_checks
                if dict(requirement_entries(self.goals.snapshot())).get(c.requirement_id) == c.requirement_text
            ],
            "claims": [
                {
                    "id": item.id,
                    "statement": item.statement,
                    "evidence_refs": list(item.evidence_refs),
                    "needs_refresh": item.needs_refresh,
                }
                for item in active.values()
                if item.id in used
            ],
            "guidance": REVIEW_GUIDANCE,
        }

    def open_markers(self) -> dict[str, str]:
        """The ! or ? of each requirement and constraint the Brief still marks, in contract order."""
        coverage = self._current_claims().state.requirement_coverage
        markers = {
            identity: _marker(coverage.get(identity)) for identity, _ in requirement_entries(self.goals.snapshot())
        }
        return {identity: marker for identity, marker in markers.items() if marker}

    async def reusable_checks(self) -> dict[str, list[str]]:
        """Only offer names actually seen passing since the last edit, never infer a new verdict."""
        for item in reversed(self.evidence.snapshot()):
            if item.kind in {"change", "error"} or item.exit_code not in {0, None}:
                break
            if item.kind != "test":
                continue
            if not is_passing_test(item) or not test_output_is_attributable(item.action_input or item.target):
                break
            output = await self.evidence.recorded_output(item)
            names = _test_names(_PASSED_TEST_RE, output)
            if names and not re.search(r"(?m)^\s*(?:FAIL\b|Tests:.*\bfailed\b)", output):
                return {evidence_id(item.sequence): names[:_TESTS_SHOWN]}
            break
        return {}

    def needs_assessment(self, identity: str, state=None) -> bool:
        state = state or self._current_claims().state
        return (
            identity in state.pending_review
            or not (state.requirement_coverage.get(identity) or RequirementCoverage()).assessed
        )

    def assessment_focus(self) -> frozenset[str]:
        """Include items without a verdict and those whose evidence has changed."""
        return frozenset(self.closing_focus())

    def closing_focus(self) -> tuple[str, ...]:
        """Requirements and constraints still open (! or ?), and those whose status is due a re-check."""
        return tuple(dict.fromkeys((*self.open_markers(), *self._current_claims().state.pending_review)))

    def closing_due(self, *, seen: int = 0) -> bool:
        """Whether a closing pass has a stale Claim to re-read against a check it has not been shown."""
        return closing_has_work(self.claims.snapshot(), self.closing_focus(), self.evidence.snapshot(), seen=seen)

    def open_items(
        self,
        explanations: Mapping[str, str] | None = None,
        checks: Mapping[str, str] | None = None,
        *,
        unchanged: bool = False,
    ) -> dict:
        """Why each remaining ! or ? is there and what to run, bounded; adds no model call or evidence."""
        return _review_unverified(
            self._current_claims(),
            requirement_entries(self.goals.snapshot()),
            explanations=explanations,
            checks=checks,
            unchanged=unchanged,
        )

    async def _assessment_evidence(self, refs, items, *, renewal=False) -> dict[str, dict]:
        """Details available on explicit inspection, including the names of tests in a run.

        Keep source definitions separate when a quiet run supplies no case identities.
        """
        records = {evidence_id(item.sequence): item for item in self.evidence.snapshot()}
        written = tuple(dict.fromkeys(path for item in records.values() for path in item.creation_candidates))
        shown = {}
        for ref in sorted(refs):
            record = records.get(ref)
            if record is None:
                continue
            entry = {
                "kind": record.kind,
                "class": record.action_class,
                **({"runner_sources": list(record.runner_sources)} if record.runner_sources else {}),
                "exit_code": record.exit_code,
                "command": statement_excerpt(record.action_input or record.target, 160),
                "output_end": " ".join(record.excerpt.split())[-300:],
            }
            if record.kind == "observation":
                entry["output_start"] = " ".join(record.excerpt.split())[:250]
            if record.kind == "test":
                # Keep the raw excerpt for diagnosis without deriving passing names or files from it.
                entry["tests"] = []
            if is_passing_test(record):
                # Source definitions identify scope, not a named pass. Mixed stdout cannot prove names.
                attributable = test_output_is_attributable(record.action_input or record.target)
                if not attributable:
                    entry["mixed_output"] = True
                output = await self.evidence.recorded_output(record)
                names = _test_names(_PASSED_TEST_RE, output) if attributable else []
                source = "its output: these passed"
                questions = [item for item in items if any(ref in claim["evidence"] for claim in item["claims"])]
                checks = [item["previous_check"] for item in questions if item.get("previous_check")]
                scopes = checks + [item["requirement"] for item in questions]
                changed_after = {
                    path
                    for later in records.values()
                    if later.sequence > record.sequence and later.kind == "change"
                    for path in later.files
                }
                raw = record.action_input or record.target
                command = _test_invocations(raw) or pipefail_test_stage(raw)
                targets = extract_files(command)
                directory, ran = await asyncio.to_thread(
                    _run_files, self._repo_path(), raw, targets, record.working_dir
                )
                files = [path for path in ran if path not in changed_after]
                # Filtered runs can only establish the tests explicitly reported as passed.
                # Only the runner's own stages can filter it: ``git commit -m`` in the same command is no
                # pytest marker filter, and ``::`` in a warning or a timing line of the output selects nothing.
                selected = _SELECTION_RE.search(_MODULE_RUN_RE.sub(" ", command) + "\n" + output)
                partial = re.search(r"\b\d+ (?:skipped|deselected)\b", output)
                filtered = selected or "::" in command
                # A file or suite count cannot identify cases. Only use names reported
                # by the runner, or explicit node IDs confirmed by a matching pass count.
                if attributable and not names and not selected:
                    ids = list(dict.fromkeys(_PYTEST_ID_RE.findall(command)))
                    passed = re.findall(r"(?m)^[ =\t]*(\d+) passed\b", output)
                    if ids and not partial and passed == [str(len(ids))] and not re.search(r"\b\d+ xfailed\b", output):
                        names = ids
                        source = "explicit selections matching the passing count"
                if not names and not filtered and directory is not None:
                    root = self._repo_path()
                    definitions = [] if partial else await asyncio.to_thread(_defined_tests, root, files)
                    if not partial and not definitions:
                        files, definitions = await asyncio.to_thread(
                            _go_package_tests, root, directory, raw, output, changed_after
                        )
                    if attributable and not definitions:
                        files, definitions = await asyncio.to_thread(
                            _summary_tests, root, directory, output, written, changed_after
                        )
                    # A quiet pytest summary cannot account for more definitions than passed cases.
                    counts = re.findall(r"(?m)^[ =\t]*(\d+) passed\b", output)
                    if definitions and (not counts or sum(map(int, counts)) >= len(definitions)):
                        entry["source_definitions"] = definitions[:_TESTS_SHOWN]
                        entry["source_files"] = files[:_TEST_FILES_READ]
                if names:
                    entry["verified_test_files"] = [
                        path for path in dict.fromkeys(files) if re.search(r"test|spec", Path(path).name, re.IGNORECASE)
                    ]
                if names and scopes:
                    excerpts = await asyncio.to_thread(
                        _test_sources, self._repo_path(), files, names, scopes, limit=16 if renewal else 8
                    )
                    if excerpts:
                        entry["test_source_excerpts"] = excerpts
                        matches = [
                            statement_excerpt(line.strip(), 180)
                            for line in output.splitlines()
                            if _PASSED_TEST_RE.match(line) and any(title in line for title in excerpts)
                        ]
                        if matches:
                            entry["matching_output"] = matches[:8]
                entry["tests"] = names[:_TESTS_SHOWN]
                if names:
                    entry["tests_from"] = source
                if len(names) > _TESTS_SHOWN:
                    entry["tests_omitted"] = len(names) - _TESTS_SHOWN
            shown[ref] = entry
        return shown

    async def _assess_reruns(self, staged: ClaimStore, keys: frozenset[str]) -> None:
        # Never use observations beyond the transaction or publish a verdict across another edit.
        end = staged.snapshot().state.processed_evidence_seq
        if any(row.sequence > end for row in self.evidence.snapshot()):
            return
        # Include already linked repository checks from this same window. A verified
        # workspace observation can settle a repository requirement, never a code claim.
        state = staged.snapshot().state
        start = self.claims.snapshot().state.processed_evidence_seq
        claims = {c.id: c for c in staged.snapshot().claims}
        observed = {
            evidence_id(row.sequence)
            for row in self.evidence.snapshot()
            if row.sequence > start and row.kind == "observation" and row.exit_code == 0 and row.outcome == "ok"
        }
        repo_checks = frozenset(
            key
            for key, record in state.requirement_status.items()
            if record.expired
            and record.about == "repository_state"
            and any(
                observed.intersection(claims[cid].evidence_refs)
                for cid in state.requirement_coverage.get(key, RequirementCoverage()).claim_ids
            )
        )
        await self.assess_requirements(recheck=keys | repo_checks, staged=staged)

    async def assess_requirements(
        self, *, linked_only: bool = False, recheck: frozenset[str] = frozenset(), staged: ClaimStore | None = None
    ) -> tuple[dict[str, str], dict[str, str], dict[str, str]]:
        """Compare requirements with current work. Existing links only suggest where to look."""
        self.assessment_error = ""
        self.failed_assessment_ids = ()
        store = staged or self.claims
        snapshot = (
            store.snapshot_for_review(frozenset(), repo_path=self._repo_path()) if staged else self._current_claims()
        )
        coverage = snapshot.state.requirement_coverage
        open_now = recheck or self.assessment_focus()
        requirements = [
            row
            for row in requirement_entries(self.goals.snapshot())
            if row[0] in open_now
            and (row[0] in recheck if recheck else self.needs_assessment(row[0], snapshot.state))
            and (not linked_only or (coverage.get(row[0]) or RequirementCoverage()).claim_ids)
        ]

        def result(accepted):
            for identity in accepted:
                self._assessment_errors.pop(identity, None)
            self._assessment_errors.update(dict.fromkeys(self.failed_assessment_ids, self.assessment_error))
            state = (store.snapshot() if staged else self._current_claims()).state
            records = {
                identity: record
                for identity, record in state.requirement_status.items()
                if identity in state.requirement_coverage and state.requirement_coverage[identity].assessed
            }
            return (
                accepted,
                {identity: record.why for identity, record in records.items() if record.why},
                {identity: record.check for identity, record in records.items() if record.check},
            )

        model = self._model()
        if not requirements or self._workspace_evidence_pending(self):
            return result({})
        if model is None:
            self.assessment_error = "model_unavailable"
            self.failed_assessment_ids = tuple(key for key, _ in requirements)
            return result({})
        items = [
            {
                "id": key,
                "requirement": text,
                "suggested_claims": list(coverage.get(key, RequirementCoverage()).claim_ids),
            }
            for key, text in requirements
        ]
        active = set(snapshot.state.active_ids)
        evidence = self.evidence.snapshot()
        records = {evidence_id(row.sequence): row for row in evidence}
        root = Path(self._repo_path()).resolve()
        claims = {
            claim.id: {
                "statement": claim.statement,
                "sources": claim_sources(claim.evidence_refs, records, root),
                "kind": claim.kind,
                **(
                    {"summary": claim.evidence_digest}
                    if claim.evidence_digest and claim.evidence_digest != claim.statement
                    else {}
                ),
            }
            for claim in snapshot.claims
            if claim.id in active
            and not claim.needs_refresh
            and not claim.superseded_by
            and not claim.assumes_external_provision
        }
        expired = {cid for key, _ in requirements for cid in coverage.get(key, RequirementCoverage()).expired_ids}
        opaque = {evidence_id(row.sequence) for row in evidence if row.may_have_changed_files and row.opaque_write}
        recheck_reads = frozenset(
            ref
            for claim in snapshot.claims
            if claim.id in expired and opaque.intersection(claim.evidence_refs)
            for ref in claim.evidence_refs
        )
        change_context = await asyncio.to_thread(
            review_change_context, self._repo_path(), evidence, recheck_reads=recheck_reads
        )
        requested = dict(requirements)
        reruns = {ref for key in requested for ref in snapshot.state.reruns.get(key, ())}
        recent_checks = {
            ref: {
                "target": item.target,
                "working_dir": item.working_dir,
                "outcome": item.outcome,
                "exit_code": item.exit_code,
                "output_excerpt": item.excerpt,
            }
            for item in evidence
            if (ref := evidence_id(item.sequence)) in reruns
        }
        original_request = self._extracted_input[0] if self._extracted_input else self._pending_contract

        try:
            proposed = await structured_call(
                model,
                system_prompt=REVIEW_PROMPT,
                user_prompt=json.dumps(
                    {
                        "original_request": original_request,
                        "workspace": str(root),
                        "items": items,
                        "claims": claims,
                        **change_context,
                        **({"recent_checks": recent_checks} if recent_checks else {}),
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                response_schema=deepcopy(REVIEW_SCHEMA),
                parse=lambda reply: parse_assessments(
                    reply.text, requested, claims, {**change_context["changes"], **recent_checks}
                ),
                settings=replace(
                    self._call_settings,
                    attempts=1,
                    timeout_seconds=min(self._call_settings.timeout_seconds, _ASSESS_TIMEOUT_SECONDS),
                    total_timeout_seconds=_ASSESS_TIMEOUT_SECONDS,
                ),
            )
        except ModelCallError as exc:
            self.assessment_error = exc.code
            self.failed_assessment_ids = tuple(item["id"] for item in items)
            return result({})  # the earlier markers and the ledger's own reasons stand in
        if (
            self._observations_pending()
            or self.evidence.snapshot() != evidence
            or store.snapshot().state.revision != snapshot.state.revision
        ):
            self.assessment_error = "review_input_changed"
            self.failed_assessment_ids = tuple(requested)
            return result({})
        last_seq = evidence[-1].sequence if evidence else 0
        proposed = {key: replace(row, assessed_seq=last_seq) for key, row in proposed.items()}
        accepted = await store.record_requirement_status(proposed, repo_path=self._repo_path())
        # A forced review cannot silently fall back to verdicts from the previous snapshot.
        if missing := tuple(key for key in requested if key not in accepted):
            self.assessment_error = "missing_assessment"
            self.failed_assessment_ids = missing
        return result(accepted)

    def review_checks(self) -> tuple[str, ...]:
        """Only the current assessment supplies next steps. Prior comparisons remain in contract_review."""
        state = self._current_claims().state
        actions = [
            f"{identity}: {row.guidance}"
            for identity, _ in requirement_entries(self.goals.snapshot())
            if (row := state.requirement_status.get(identity))
            and row.guidance
            and (coverage := state.requirement_coverage.get(identity))
            and coverage.assessed
        ]
        return tuple(actions[:5])

    async def exploration_context(self, budget: int = 60_000, per_item: int = 8_000) -> str:
        """Recorded tool output so far, newest first within ``budget`` characters, for grounding a task contract."""
        parts, used = [], 0
        for record in reversed(self.evidence.snapshot()):
            output = (await self.evidence.recorded_output(record))[:per_item]
            text = f"[{evidence_id(record.sequence)} {record.kind}] {record.summary or record.tool_name}\n{output}"
            if used + len(text) > budget:
                break
            parts.append(text)
            used += len(text)
        return "\n\n".join(reversed(parts))

    async def inspect(self, refs=()):
        inspector = ClaimInspector(
            self.claims,
            self.evidence,
            self.goals,
            self._directory,
            self._detail_entry,
            self._detail_renderer,
            model=self._model(),
            call_settings=self._call_settings,
            assessment_evidence=self._assessment_evidence,
            snapshot=self.current_claims(),
        )
        result = await inspector.inspect_claims(list(refs))
        self.last_searches = tuple(inspector.searches)
        return result.replace("inspect_claims", self._detail_entry) if not refs else result

    @_session_activity
    async def start(
        self,
        issue: str,
        *,
        input_contract: bool = False,
        revise: bool = False,
        repository_context: str = "",
        force_reextract: bool = False,
        user_messages: tuple[str, ...] = (),
        require_extraction: bool = False,
    ) -> None:
        if not issue.strip():
            raise ValueError("task text must not be empty")
        async with self._setup_lock:
            # Evidence before any task is exploration, not a task being replaced.
            replacing = bool(self.goals.snapshot().description) and bool(self.evidence.snapshot())
            if replacing and not revise and not (input_contract and not self.claims.snapshot().claims):
                raise ValueError("start a new session before replacing a task with recorded evidence")
            extraction_input = (issue.strip(), repository_context)
            goal = self.goals.snapshot()
            if (
                not force_reextract
                and self._extracted_input == extraction_input
                and not self.contract_error
                and reviewable(goal)
            ):
                return
            extraction = None
            extraction_failure = ""
            model = self._model()
            if model is not None:
                try:
                    extraction = await extract_issue_structure(
                        model,
                        issue,
                        timeout_seconds=self._call_settings.timeout_seconds,
                        call_settings=self._call_settings,
                        repository_context=repository_context,
                        reference_context=self._task_reference_context(issue),
                        user_messages=user_messages,
                    )
                except Exception as exc:
                    extraction_failure = safe_failure(exc)
                    logger.warning("Task extraction failed: %s", safe_failure(exc))
            # The model reconciles the complete ordered dialogue. Regex recovery
            # may only restore wording from the newest message, not revive a
            # temporary restriction that the user has explicitly superseded.
            fallback_input = user_messages[-1] if len(user_messages) > 1 else issue
            goal = generate_issue_layer(fallback_input, extraction=extraction, extraction_fallback=extraction is None)
            # Retain the last valid contract and its verdicts until a complete replacement is available.
            has_previous = reviewable(self.goals.snapshot())
            if not reviewable(goal) or (extraction is None and (require_extraction or has_previous)):
                self._pending_contract = issue
                self._pending_messages = user_messages
                self.contract_error = extraction_failure or "no_requirements"
                if extraction is None and (require_extraction or has_previous):
                    raise ValueError(
                        "Brief requirement refresh failed; previous contract retained. Retry requirements update."
                    )
                if has_previous:
                    return
            else:
                self.contract_error = ""
            if extraction_failure:
                goal = replace(
                    goal,
                    conclusions=tuple(
                        replace(item, content=f"extraction=regex_fallback ({extraction_failure})")
                        if item.tag == "extraction"
                        else item
                        for item in goal.conclusions
                    ),
                )
            if revise:
                previous = self.claims.snapshot().state
                self.notifications = BriefNotifications()
                await self.claims.commit(
                    ClaimDelta(),
                    phase="task-update",
                    evidence_delta_ids=frozenset(),
                    processed_evidence_seq=previous.processed_evidence_seq,
                    processed_step=previous.processed_step,
                    replace_requirement_coverage=True,
                    append_brief=False,
                )
            await self.goals.replace(goal)
            self._assessment_errors.clear()
            self._extracted_input = extraction_input if extraction is not None and not self.contract_error else None
            self._pending_contract = issue if self._extracted_input is None else ""
            self._pending_messages = user_messages if self._pending_contract else ()
            await self._events.publish(GoalUpdated(state=goal, session_id=self._session_id))
            if revise:
                # Revised R/K identities must not retain the previous task's
                # coverage in consumers that keep their own Claims projection.
                snapshot = self.claims.snapshot()
                await self._events.publish(
                    ClaimsUpdated(state=snapshot.state, items=snapshot.claims, session_id=self._session_id)
                )
            await self.publish_maintenance_status()

    def _current_claims(self):
        """Project pending mutations without consuming evidence or rewriting the ledger."""
        processed = self.claims.snapshot().state.processed_evidence_seq
        evidence = self.evidence.snapshot()
        snapshot = self.claims.snapshot_for_review(
            frozenset(evidence_id(item.sequence) for item in evidence if item.sequence > processed),
            repo_path=self._repo_path(),
        )
        return review_state(snapshot, evidence, self._assessment_errors)

    def current_claims(self):
        """The claim view the Brief and the review show, assessed statuses included."""
        return self._current_claims()

    def _brief(self, phase: str = "") -> str:
        if self.contract_error:
            return (
                f"Requirements unavailable ({self.contract_error}). Update requirements before reviewing. "
                "Any previous assessments are historical."
            )
        return render_active_brief(
            self._current_claims(),
            self.goals.snapshot(),
            self.evidence.snapshot(),
            phase=phase,
            repo_path=self._repo_path(),
            brief_budget_chars=self._brief_budget_chars,
            detail_entry=self._detail_entry,
            detail_renderer=self._detail_renderer,
            review_only=self.claims.review_only,
        )

    @_session_activity
    async def _maintain(
        self,
        *,
        phase: str = "",
        output: str = "",
        stage_end: bool = False,
        coverage=None,
        drain_conversation=True,
        reassess_requirements: bool = False,
        recover_pending: tuple[str, ...] = (),
        closing_focus: tuple[str, ...] = (),
    ) -> None:
        async with self._maintenance_lock:
            if output.strip():
                identity = f"phase:{len(self.statements.seen)}"
                await self.record_agent_statement(identity, output, phase=phase)
            model = self._model()
            if model is None:
                self._maintenance_error = "model_unavailable"
                await self.publish_maintenance_status()
                return
            evidence = self.evidence.snapshot()
            step = evidence[-1].sequence if evidence else 0
            statement_batch = self.statements.batch()
            user_batch = self.user_inputs.batch()
            before_revision = self.claims.snapshot().state.revision
            self._trigger.maintenance_scheduled(step)
            self._maintenance_running = True
            self._maintenance_error = ""
            try:
                await self.publish_maintenance_status()
                await self.claims.mark_maintenance_attempt(step)
                deadline = time.monotonic() + self._call_settings.total_timeout_seconds
                if self._pending_contract:
                    await self._recover_contract(model, deadline)
                    if self.contract_error:
                        raise ValueError("No current reviewable requirements or constraints.")
                await self._runner.maintain(
                    model,
                    phase=phase,
                    phase_output=output,
                    stage_end=stage_end,
                    reassess_requirements=reassess_requirements,
                    recover_pending=recover_pending,
                    closing_focus=closing_focus,
                    repo_path=self._repo_path(),
                    mechanical_requirement_coverage=coverage or {},
                    agent_statements=statement_batch or (((step, output),) if output else ()),
                    user_messages=user_batch,
                    # Ordinary maintenance also drains long reasoning under the same
                    # total deadline and batch cap; it need not wait for turn end.
                    conversation_batches=self._conversation_batches if drain_conversation or stage_end else None,
                    on_conversation_committed=self._acknowledge_conversation,
                    model_name=getattr(model, "model_id", ""),
                    deadline=deadline,
                )
                current = self.claims.snapshot().state
                if current.last_maintenance_ok and current.revision > before_revision:
                    self._prepare_delivery(maintained=True)
            except asyncio.CancelledError:
                self._maintenance_error = "cancelled"
                raise
            except Exception as exc:
                self._maintenance_error = safe_failure(exc)
                raise
            finally:
                self._maintenance_running = False
                self._maintenance_reason = ""
                await self.publish_maintenance_status()

    async def _recover_contract(self, model, deadline):
        # One retry per existing maintenance window, sharing its total deadline.
        # Keep public R/K identities stable if Claims already refer to fallback IDs.
        async with self._setup_lock:
            if not self._pending_contract:
                return
            try:
                repository_context = await self.exploration_context()
                extraction = await extract_issue_structure(
                    model,
                    self._pending_contract,
                    timeout_seconds=self._call_settings.timeout_seconds,
                    call_settings=replace(self._call_settings, attempts=1),
                    repository_context=repository_context,
                    deadline=deadline,
                    reference_context=self._task_reference_context(self._pending_contract),
                    user_messages=self._pending_messages,
                )
            except Exception as exc:
                logger.warning("Task contract recovery deferred: %s", safe_failure(exc))
                return
            latest = self._pending_messages[-1] if self._pending_messages else self._pending_contract
            goal = generate_issue_layer(latest, extraction=extraction)
            if not reviewable(goal):
                self.contract_error = "no_requirements"
                return
            previous = self.goals.snapshot()
            if self.claims.snapshot().claims:
                clarified = {
                    (item.tag, " ".join(item.content.split()).casefold())
                    for item in goal.conclusions
                    if item.reference_derived
                }
                kept = tuple(
                    replace(item, reference_derived=True)
                    if (item.tag, " ".join(item.content.split()).casefold()) in clarified
                    else item
                    for item in previous.conclusions
                    if item.tag != "extraction"
                )
                known = {(item.tag, " ".join(item.content.split()).casefold()) for item in kept}
                added = tuple(
                    item
                    for item in goal.conclusions
                    if item.tag in {"criteria", "constraint"}
                    and (item.tag, " ".join(item.content.split()).casefold()) not in known
                )
                goal = replace(goal, conclusions=kept + added)
            await self.goals.replace(goal)
            self._extracted_input = (self._pending_contract.strip(), repository_context)
            self._pending_contract = ""
            self._pending_messages = ()
            self.contract_error = ""
            await self._events.publish(GoalUpdated(state=goal, session_id=self._session_id))

    def _conversation_batches(self):
        return self.statements.batch(), self.user_inputs.batch()

    def _acknowledge_conversation(self, agent_statements, user_messages):
        # The runner knows which committed batch actually included these
        # excerpts. A cursor comparison alone is unsafe with concurrent tools.
        self.statements.acknowledge(tuple(item for item in agent_statements if isinstance(item, dict)))
        self.user_inputs.acknowledge(user_messages)

    def maintenance_status(self) -> MaintenanceStatus:
        """Project authoritative progress once, so frontends need no scheduling rules."""
        state = self.claims.snapshot().state
        latest = max((item.sequence for item in self.evidence.snapshot()), default=0)
        pending = max(0, latest - state.processed_evidence_seq)
        decision = self._trigger.preview()
        error = self._maintenance_error or state.last_maintenance_error
        phases = (
            (self._maintenance_running, "running"),
            (self._manual, "queued"),
            (bool(error) or not state.last_maintenance_ok, "failed"),
            (pending > 0 or self.pending_statement_chars > 0, "waiting"),
        )
        phase = next((name for applies, name in phases if applies), "idle")
        return MaintenanceStatus(
            pending_evidence=pending,
            pending_statement_chars=self.pending_statement_chars,
            phase=phase,
            reason=self._maintenance_reason if self._maintenance_running else decision.reason,
            remaining=decision.remaining,
            error=error,
        )

    async def publish_maintenance_status(self) -> None:
        await self._events.publish(
            MaintenanceStatusUpdated(state=self.maintenance_status(), session_id=self._session_id)
        )
        await self.publish_brief()

    async def publish_brief(self) -> None:
        """Publish current working information from the same model-facing renderer."""
        snapshot = self._current_claims()
        active = {item.id: item for item in snapshot.claims if item.id in snapshot.state.active_ids}
        evidence = self.evidence.snapshot()
        latest = evidence[-1].sequence if evidence else 0
        await self._events.publish(
            BriefUpdated(
                text=self.brief_for_request(),
                tensions=tuple(tension_lines(active, snapshot.conflict_notes)),
                # UI counts the complete known coverage; only model Briefs use
                # the four-file budget. Do not present a truncated count as total.
                already_read=tuple(render_previously_read(evidence, root=self._repo_path(), max_files=len(evidence))),
                attention=tuple(
                    attention_lines(snapshot, requirement_entries(self.goals.snapshot()), current_step=latest)
                ),
                freshness=evidence_status(snapshot, evidence) if evidence else "",
                session_id=self._session_id,
            )
        )

    async def before_fork(self) -> None:
        current = asyncio.current_task()
        tasks = tuple(task for task in self._tasks if task is not current)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def before_session_transition(self) -> None:
        await self.before_fork()

    def contribute_session_state(self) -> dict:
        if (
            not self.goals.snapshot().description
            and not self.evidence.snapshot()
            and not self.claims.snapshot().claims
            and not self.statements.seen
            and not self.user_inputs.seen
        ):
            return {STATE_KEY: None}
        return {
            STATE_KEY: {
                "schema_version": 1,
                "artifact_directory": str(self._directory) if self._directory is not None else None,
                "goal": self.goals.serialize(),
                "pending_contract": self._pending_contract,
                "pending_messages": list(self._pending_messages),
                "contract_error": self.contract_error,
                "assessment_errors": dict(self._assessment_errors),
                "extracted_input": self._extracted_input,
                "evidence": self.evidence.serialize(),
                "claims": self.claims.serialize(),
                "assistant_statements": self.statements.serialize(),
                "user_inputs": self.user_inputs.serialize(),
                "brief_notifications": self.notifications.serialize(),
            }
        }

    async def restore_session_state(self, state: Mapping) -> None:
        values = decode_state(state.get(STATE_KEY))
        pending_contract = (state.get(STATE_KEY) or {}).get("pending_contract", "")
        if not isinstance(pending_contract, str):
            raise ValueError("invalid pending task contract")
        extracted_input = (state.get(STATE_KEY) or {}).get("extracted_input")
        if extracted_input is not None and (
            not isinstance(extracted_input, (list, tuple))
            or len(extracted_input) != 2
            or not all(isinstance(item, str) for item in extracted_input)
        ):
            raise ValueError("invalid task extraction input")
        statements = StatementBuffer((state.get(STATE_KEY) or {}).get("assistant_statements"))
        user_inputs = StatementBuffer((state.get(STATE_KEY) or {}).get("user_inputs"))
        notifications = BriefNotifications((state.get(STATE_KEY) or {}).get("brief_notifications"))
        await self.before_fork()
        await self._restore_artifact_references(state.get(STATE_KEY), values[1])
        await self.goals.restore(values[0])
        await self.evidence.restore(values[1])
        await self.claims.restore(values[2], repo_path=self._repo_path())
        self.statements = statements
        self.user_inputs = user_inputs
        self.notifications = notifications
        self._pending_contract = pending_contract
        core = state.get(STATE_KEY) or {}
        self._pending_messages = tuple(core.get("pending_messages", ()))
        self.contract_error = core.get("contract_error", "")
        self._assessment_errors = dict(core.get("assessment_errors", {}))
        self._manual = False
        self._maintenance_running = False
        self._maintenance_reason = ""
        self._maintenance_error = ""
        self._extracted_input = tuple(extracted_input) if extracted_input is not None else None
        cursor = self.claims.snapshot().state.last_maintenance_attempt_step
        self._trigger = MaintenanceTriggerState(
            self._maintenance_config,
            min_steps=self._maintenance_interval,
            urgent_steps=_URGENT_STEPS,
            last_maintenance_step=cursor,
        )
        self._trigger.replay_unmaintained(self.evidence.snapshot())
        await self._events.publish(GoalUpdated(state=self.goals.snapshot(), session_id=self._session_id))
        await self._events.publish(EvidenceUpdated(items=self.evidence.snapshot(), session_id=self._session_id))
        snapshot = self.claims.snapshot()
        await self._events.publish(
            ClaimsUpdated(
                state=snapshot.state,
                items=snapshot.claims,
                latest_brief=snapshot.latest_brief,
                session_id=self._session_id,
            )
        )
        await self.publish_maintenance_status()

    async def _restore_artifact_references(self, envelope, evidence):
        """A fork owns a copy of referenced raw outputs, not writable parent files.

        Old snapshots without a location retain the existing host-copy behavior.
        This copies only bounded, canonical evidence files, not arbitrary paths,
        the host conversation, or an entire historical data directory.
        """
        source = (envelope or {}).get("artifact_directory")
        if not source or self._directory is None or Path(source) == self._directory:
            return
        source = Path(source)
        if not source.is_absolute():
            raise ValueError("Invalid Brief artifact directory")

        def copy():
            for item in evidence or ():
                relative = item.get("raw_path")
                if not relative:
                    continue
                if relative != f"evidence/raw/E-{item['sequence']:03d}.txt":
                    raise ValueError("Invalid Brief raw evidence reference")
                with self._artifacts.open_verified_binary(source / relative) as stream:
                    content = stream.read(65536 + 256)
                destination = self._directory / relative
                if destination.exists():
                    with self._artifacts.open_verified_binary(destination) as stream:
                        if stream.read() != content:
                            raise ValueError("Conflicting evidence at restored data location")
                else:
                    self._artifacts.write_text(destination, content.decode("utf-8"))

        await asyncio.to_thread(copy)
