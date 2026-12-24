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
from .briefing.failures import failed_check_reviews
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
from .claims.store import ClaimDelta, ClaimStore, complete_file_pass
from .conversation.statements import StatementBuffer
from .events import BriefUpdated, ClaimsUpdated, EvidenceUpdated, GoalUpdated, MaintenanceStatusUpdated
from .evidence.actions import (
    _command_basename,
    _shell_stages,
    _test_invocations,
    _unwrap_command_argv,
    is_test_attempt,
    is_test_command,
)
from .evidence.models import is_passing_test
from .evidence.observation import ToolObservation, record_observation
from .evidence.tracker import EvidenceTracker
from .gate.maintenance import MaintenanceStatus, MaintenanceTriggerConfig, MaintenanceTriggerState
from .model_calls.policy import CallSettings, ModelCallError, safe_failure, structured_call
from .review import REVIEW_PROMPT, REVIEW_SCHEMA, parse_assessments, review_changes
from .state import STATE_KEY, decode_state
from .task_contract.extraction import extract_issue_structure, generate_issue_layer, requirement_entries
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
_CHECK_QUOTE = 200
_OPEN_REASONS = ("check_error", "stale_check", "runner_status_unknown", "limited_check", "no_linked_check")
# The ledger's own one-sentence reason for a marker, used when no written explanation is available.
_OPEN_WHY = {
    "check_error": "The latest check linked to it ended in an error.",
    "stale_check": "A check covered it, but the code changed afterwards and the check was not run again.",
    "runner_status_unknown": "A test command ran, but the test runner's own exit status was not captured.",
    "limited_check": "The available information covers only part of this requirement.",
    "no_linked_check": "The current work does not establish this requirement.",
}
# The ledger's own next check for a marker, used when no written one is available.
_OPEN_CHECK = {
    "check_error": "Fix the cause of the error, then run that check again on the final code.",
    "stale_check": "Run the same check again on the final code.",
    "runner_status_unknown": "Run the focused test directly so that the test runner's own exit status is recorded.",
    "limited_check": "Compare the remaining condition with the current implementation.",
    "no_linked_check": "Locate the relevant implementation and address any missing behaviour.",
}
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


def _run_files(root: str, command: str, files) -> tuple[str | None, list[str]]:
    """Where a command's leading ``cd`` steps leave it, and its files as paths from the repository root.

    A runner started after ``cd packages/core`` names its files from there, while edits and the
    reader of test files name them from the root. A directory outside the repository counts as the
    root. The directory is None when a later step changes it again: then nothing says where the runner ran.
    """
    if not root:
        return None, list(files)
    base, directory = Path(root).resolve(), Path()
    while step := re.match(r"\s*cd\s+(\S+)\s*&&\s*", command):
        command = command[step.end() :]
        target = (base / directory / step[1].strip("'\"")).resolve()
        directory = target.relative_to(base) if target.is_relative_to(base) else Path()
    if re.search(r"(?:^|[;&|(\n])\s*cd\s", command):
        return None, list(files)
    return "" if directory == Path() else directory.as_posix(), [
        (directory / path).as_posix() if (base / directory / path).is_file() else path for path in files
    ]


def _summary_tests(root: str, directory: str, output: str, first=(), changed=()) -> tuple[list[str], list[str]]:
    """Files and tests of a run whose output has one line per passed file and the number of its tests.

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
    """Test files and tests of a passing ``go test`` of local package directories, whose output names none.

    Without ``-v`` it prints one ``ok`` line per package. What it ran is the ``Test`` functions in those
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
    # Allocate excerpts for both orders before general checks consume the bounded source budget.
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
        if _isolation_roles(requirement):
            for title in matches:
                selected[title] = candidates[title]
                if len(selected) == limit:
                    return selected
        else:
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


def _isolation_roles(requirement: str) -> dict[str, str]:
    """Anchor roles only when distinct clauses identify each side unambiguously."""
    parts = re.split(r"[;,，；。]|[.]\s+|\band\b", requirement, flags=re.IGNORECASE)  # noqa: RUF001  # Chinese clause delimiters
    actors = [part.strip() for part in parts if re.search(_INDEPENDENT, part, re.IGNORECASE)]
    protected = [part.strip() for part in parts if re.search(_PROTECTED, part, re.IGNORECASE)]
    if len(actors) == len(protected) == 1 and actors != protected:
        return {"actor": actors[0], "protected": protected[0]}
    return {}


_INDEPENDENT = r"\bindependen(?:t|tly|ce)\b|\bin isolation\b|独立|隔离"
_PROTECTED = r"\b(?:not|never|without|unchanged|unaffected|untouched)\b|不|未"


def _marker(coverage) -> str:
    """The Brief's own ! or ? for a requirement; empty when it carries no marker."""
    return _coverage_marker(coverage or RequirementCoverage()).strip()


def _open_requirements(snapshot, requirements, evidence):
    """Each requirement the Brief still marks ! or ?, with the reason the ledger gives; alters nothing."""
    records = {evidence_id(e.sequence): e for e in evidence}
    active = set(snapshot.state.active_ids)
    observations = {}
    for claim in snapshot.claims:
        if (
            (claim.id not in active and not claim.needs_refresh)
            or claim.kind != "observation"
            or claim.superseded_by
            or claim.assumes_external_provision
        ):
            continue
        for ref in claim.evidence_refs:
            e = records.get(ref)
            if not e:
                continue
            # A compound edit may end in a real test pipeline. Its bounded target
            # can omit that last command (ABS E-099); the recorded input retains it.
            cmd = (e.action_input or e.target).strip()
            last = cmd.splitlines()[-1] if cmd else ""
            attempt = (
                e.kind == "test"
                or e.action_class in {"test", "new_test"}
                or (e.tool_kind == "shell" and is_test_attempt(last))
            )
            if not attempt and e.action_class not in {"self_script", "reproduce"}:
                continue
            if claim.needs_refresh:
                reason = "stale_check"
            elif e.outcome == "error":
                reason = "check_error"
            elif attempt and (
                e.exit_code is None
                or (
                    e.tool_kind == "shell"
                    and e.action_class not in {"test", "new_test"}
                    and not is_test_command(e.target)
                )
            ):
                reason = "runner_status_unknown"
            else:
                reason = "limited_check"
            rank = (not claim.needs_refresh, e.sequence, claim.created_step, claim.id)
            if claim.id not in observations or rank > observations[claim.id][0]:
                observations[claim.id] = rank, reason, claim, ref, last

    rows = []
    for identity, content in requirements:
        coverage = snapshot.state.requirement_coverage.get(identity)
        marker = _marker(coverage)
        if not marker:
            continue
        linked = (*coverage.claim_ids, *coverage.expired_ids) if coverage else ()
        best = max((observations[c] for c in linked if c in observations), key=lambda row: row[0], default=None)
        rows.append(
            {
                "id": identity,
                "marker": marker,
                "reason": best[1] if best else "no_linked_check",
                "requirement": content,
                "claim_ids": coverage.claim_ids if coverage else (),
                "expired_ids": coverage.expired_ids if coverage else (),
            }
        )
    # ! before ?, then the reason a single focused check is most likely to settle.
    rows.sort(key=lambda row: (row["marker"] == "?", _OPEN_REASONS.index(row["reason"])))
    return rows


def _review_unverified(
    snapshot,
    requirements,
    evidence,
    limit=8,
    explanations=None,
    checks=None,
    unchanged=False,
):
    """The final review's open list: each marked requirement, why it is marked and the check that settles it.

    ``explanations`` and ``checks`` are the sentences written after the closing maintenance pass; a
    requirement without one gets the ledger's own. Requirements sharing all three share a row.
    ``unchanged`` means the same items were open at the previous review: asking for another review
    would only repeat it, so the agent is told to report the items instead.
    """
    groups = {}
    for row in _open_requirements(snapshot, requirements, evidence):
        # A rejected "met" verdict can still say the masked run passed.
        if row["reason"] == "runner_status_unknown" and not (checks or {}).get(row["id"]):
            why, check = _OPEN_WHY[row["reason"]], _OPEN_CHECK[row["reason"]]
        else:
            why = (explanations or {}).get(row["id"]) or _OPEN_WHY[row["reason"]]
            check = (checks or {}).get(row["id"]) or _OPEN_CHECK[row["reason"]]
        groups.setdefault((row["marker"], why, check), []).append(row["id"])
    if not groups:
        return {}
    shown = list(groups)[:limit]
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
        "omitted_items": sum(len(groups[key]) for key in list(groups)[limit:]),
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
    ):
        self._task_reference_context = task_reference_context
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
            if not is_passing_test(item):
                break
            output = await self.evidence.recorded_output(item)
            names = _test_names(_PASSED_TEST_RE, output)
            if names and not re.search(r"(?m)^\s*(?:FAIL\b|Tests:.*\bfailed\b)", output):
                return {evidence_id(item.sequence): names[:_TESTS_SHOWN]}
            break
        return {}

    def needs_assessment(self, identity: str) -> bool:
        state = self.claims.snapshot().state
        status = state.requirement_status.get(identity)
        return not (state.requirement_coverage.get(identity) or RequirementCoverage()).assessed or bool(
            status and status.needs_assessment
        )

    def assessment_focus(self) -> frozenset[str]:
        """A repository-test marker can disappear before an expired verdict is renewed."""
        statuses = self._current_claims().state.requirement_status
        return frozenset(self.open_markers()).union(
            key for key, row in statuses.items() if row.expired or row.needs_assessment
        )

    def closing_focus(self) -> tuple[str, ...]:
        """Requirements and constraints still open (! or ?), and those whose status is due a re-check."""
        return tuple(dict.fromkeys((*self.open_markers(), *self.claims.snapshot().state.pending_status_checks)))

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
            self.evidence.snapshot(),
            explanations=explanations,
            checks=checks,
            unchanged=unchanged,
        )

    async def _assessment_evidence(self, refs, items, *, renewal=False) -> dict[str, dict]:
        """Details available on explicit inspection, including the names of tests in a run.

        The names come from the run's saved output, else from the test files it ran, else, for a run that
        names no file, from the test files written in this session.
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
                output = await self.evidence.recorded_output(record)
                names = _test_names(_PASSED_TEST_RE, output)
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
                directory, ran = await asyncio.to_thread(_run_files, self._repo_path(), record.target, record.files)
                files = [path for path in ran if path not in changed_after]
                # A tail may list a few names but report a complete, unfiltered file run.
                # Filtered runs can only establish the tests explicitly reported as passed.
                # Only the runner's own stages can filter it: ``git commit -m`` in the same command is no
                # pytest marker filter, and ``::`` in a warning or a timing line of the output selects nothing.
                command = _test_invocations(record.target) or record.target
                selected = _SELECTION_RE.search(_MODULE_RUN_RE.sub(" ", command) + "\n" + output)
                partial = re.search(r"\b\d+ (?:skipped|deselected)\b", output)
                filtered = selected or partial or "::" in command
                count = None
                definitions: list[str] = []
                if not filtered:
                    count = re.search(r"(?m)^Tests:\s+(\d+) passed, (\d+) total\s*$", output)
                    if not names or (count and len(names) < int(count[1])):
                        definitions = await asyncio.to_thread(_defined_tests, self._repo_path(), files)
                        if not names and not definitions and record.action_class == "new_test" and not record.files:
                            files = [path for path in written if path not in changed_after]
                            definitions = await asyncio.to_thread(_defined_tests, self._repo_path(), files)
                            source = "the test files written in this session, which it ran with the rest"
                        elif not names:
                            source = "the test files it ran"
                        if not count or (
                            int(count[1]) == int(count[2]) == len(definitions) and set(names) <= set(definitions)
                        ):
                            if names:
                                source = "the full test file matched the passing count; output showed only some names"
                            names = definitions
                # The files of a run can come from another part of its command (``git add`` after
                # ``npm test``). A passing count above what those files define means the runner
                # covered more than them: treat it as a suite run like one that names no file.
                if (
                    (not record.files or (count and int(count[1]) > len(definitions)))
                    and not names
                    and count
                    and count[1] == count[2]
                    and not any(
                        later.sequence > record.sequence and later.kind == "change" and later.opaque_write
                        for later in records.values()
                    )
                    and not re.search(r"(?m)^FAIL\s", output)
                ):
                    # Only a current unfiltered PASS for this exact file can reuse earlier named output.
                    passed = set(re.findall(r"(?m)^PASS\s+(\S+\.(?:[jt]sx?))\s*(?:\(.*\))?$", output))
                    reads = 0
                    for old in reversed(tuple(records.values())[-64:]):
                        if not passed or reads >= 3:
                            break
                        if old.sequence >= record.sequence or not is_passing_test(old):
                            continue
                        matched = [path for path in old.files if path in passed and path not in changed_after]
                        if len(matched) != 1:
                            continue
                        reads += 1
                        prior = await self.evidence.recorded_output(old)
                        titles = _test_names(_PASSED_TEST_RE, prior)
                        if not re.search(r"(?m)^PASS\s+" + re.escape(matched[0]) + r"(?:\s|$)", prior):
                            continue
                        definitions = await asyncio.to_thread(_defined_tests, self._repo_path(), matched)
                        if (
                            not titles
                            and len(old.files) == 1
                            and complete_file_pass(old)
                            and complete_file_pass(record)
                        ):
                            # A silent single-file run supplies the count. The later suite must
                            # explicitly pass the same file without intervening edits.
                            total = re.search(r"(?m)^Tests:\s+(\d+) passed,", prior)
                            if (
                                total
                                and len(definitions) == int(total[1])
                                and not any(
                                    item.kind == "change" and old.sequence < item.sequence < record.sequence
                                    for item in records.values()
                                )
                            ):
                                titles = definitions
                        if not titles or set(titles) != set(definitions) or len(names) + len(titles) > int(count[1]):
                            continue
                        if not names:
                            files = []
                        files.extend(matched)
                        names.extend(titles)
                        passed.remove(matched[0])
                        entry.setdefault("named_runs", {})[matched[0]] = evidence_id(old.sequence)
                    if names:
                        source = "current suite PASS by file; prior output or complete file count matched to current definitions"
                if not names and not selected:
                    # Quiet output (``pytest -q``, ``go test`` without ``-v``, a reporter with one line per
                    # file) names no test, yet the run settles which tests passed.
                    root, ids = self._repo_path(), list(dict.fromkeys(_PYTEST_ID_RE.findall(command)))
                    if ids and not partial and not re.search(r"\b\d+ xfailed\b", output):
                        names, source = ids, "its command: it ran exactly these and they passed"
                    elif "::" not in command and directory is not None and not partial:
                        files, names = await asyncio.to_thread(
                            _go_package_tests, root, directory, record.target, output, changed_after
                        )
                        source = "the test files of the Go packages it ran, narrowed by -run"
                    if not names and "::" not in command and directory is not None:
                        # A line per file tells a file with a skipped test from one whose tests all passed.
                        files, names = await asyncio.to_thread(
                            _summary_tests, root, directory, output, written, changed_after
                        )
                        source = "the test files its output reports as passed, each with that many tests"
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
            and (row[0] in recheck if recheck else self.needs_assessment(row[0]))
            and (not linked_only or (coverage.get(row[0]) or RequirementCoverage()).claim_ids)
        ]

        def result(accepted):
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
        if not requirements:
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
        claims = {
            claim.id: {"statement": claim.statement, "kind": claim.kind}
            for claim in snapshot.claims
            if claim.id in active
            and not claim.needs_refresh
            and not claim.superseded_by
            and not claim.assumes_external_provision
        }
        evidence = self.evidence.snapshot()
        changes = await asyncio.to_thread(review_changes, self._repo_path(), evidence)
        requested = dict(requirements)
        original_request = self._extracted_input[0] if self._extracted_input else self._pending_contract

        try:
            proposed = await structured_call(
                model,
                system_prompt=REVIEW_PROMPT,
                user_prompt=json.dumps(
                    {
                        "original_request": original_request,
                        "items": items,
                        "claims": claims,
                        "changes": changes,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                response_schema=deepcopy(REVIEW_SCHEMA),
                parse=lambda reply: parse_assessments(reply.text, requested, claims, changes),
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
        if self.evidence.snapshot() != evidence or store.snapshot().state.revision != snapshot.state.revision:
            self.assessment_error = "review_input_changed"
            self.failed_assessment_ids = tuple(requested)
            return result({})
        accepted = await store.record_requirement_status(proposed, repo_path=self._repo_path())
        # A forced review cannot silently fall back to verdicts from the previous snapshot.
        if recheck and not staged and (missing := tuple(key for key in requested if key not in accepted)):
            self.assessment_error = "missing_assessment"
            self.failed_assessment_ids = missing
        return result(accepted)

    def review_checks(self) -> tuple[str, ...]:
        """Bounded, actionable checks; delivery and Claim wording cannot close them."""
        snapshot = self._current_claims()
        requirements = dict(requirement_entries(self.goals.snapshot()))
        # A fresh assessment on the linked evidence takes precedence over historical
        # questions (which remain available via contract_review).
        actions = {
            rid: row.guidance
            for rid, row in snapshot.state.requirement_status.items()
            if row.guidance
            and rid in requirements
            and (snapshot.state.requirement_coverage.get(rid) or RequirementCoverage()).assessed
        }
        records = {c.id: c for c in snapshot.claims}
        active = {
            c.id: c
            for c in snapshot.claims
            if c.id in snapshot.state.active_ids and not c.needs_refresh and not c.superseded_by
        }
        checks = [
            c
            for c in snapshot.state.requirement_checks
            if c.requirement_id not in actions and c.requirement_text == requirements.get(c.requirement_id)
        ]
        # Resolutions are source-quoted by the existing maintenance call. Keep
        # the original open items so later candidate invalidation reopens them.
        resolved = {}
        answered = {}
        for check in checks:
            current = active.get(check.claim_id)
            if current is None or current.statement != check.claim_statement:
                continue
            for clause, ref, _observation, _basis in check.resolutions:
                if ref in current.evidence_refs:
                    key = check.requirement_id, " ".join(clause.split())
                    resolved[key] = max(resolved.get(key, 0), int(ref[2:]))
            for question, ref, _observation, _basis in check.question_resolutions:
                if ref in current.evidence_refs:
                    key = check.requirement_id, question
                    answered[key] = max(answered.get(key, 0), int(ref[2:]))
        tensions = [
            line + "\nCheck: inspect both original observations and test the same condition; "
            "a recorded tension is not a confirmed current defect."
            for line in tension_lines(
                active, snapshot.conflict_notes, unresolved_only=True, requirements=tuple(requirements.items())
            )
        ]
        # A recorded failed test is a historical observation, not a finding that
        # the current candidate still violates the contract. Keep its original
        # text and citation; do not retire Claims or relax successor validation.
        tracker = getattr(self, "evidence", None)
        failed_ids = (
            {row["evidence_id"] for row in failed_check_reviews(snapshot, tracker.snapshot())} if tracker else set()
        )
        historical_tensions, current_tensions = [], []
        for line in tensions:
            failed_refs = sorted(
                {
                    ref
                    for cid in re.findall(r"C-\d{3,}", line.split("\n", 1)[0])
                    if cid in active
                    for ref in active[cid].evidence_refs
                    if ref in failed_ids
                }
            )
            if failed_refs:
                historical_tensions.append(
                    "Historical failed observation (current conflict unverified): "
                    + ", ".join(failed_refs)
                    + "\n"
                    + line
                )
            else:
                current_tensions.append(line)
        # A requirement the final review assessed as met is not listed again,
        # and each other requirement gets one entry: its newest open question, with a count of the
        # rest. Claim text is shortened; the full records stay available through inspection.
        met = {
            identity for identity, coverage in snapshot.state.requirement_coverage.items() if coverage.assessed == "met"
        }
        questions: dict[str, list[str]] = {}
        seen_questions = set()
        for check in reversed(checks):
            for clause, question in check.questions:
                key = check.requirement_id, question
                created_sequence = dict(check.question_sequences).get(question, check.checked_sequence)
                if check.requirement_id in met or key in seen_questions or answered.get(key, 0) > created_sequence:
                    continue
                seen_questions.add(key)
                claim = records.get(check.claim_id)
                refs = claim.evidence_refs if claim and claim.statement == check.claim_statement else ()
                questions.setdefault(check.requirement_id, []).append(
                    f'{check.requirement_id}: Requirement: "{clause}". '
                    f'Recorded observation ({check.claim_id}): "{statement_excerpt(check.claim_statement, _CHECK_QUOTE)}". '
                    f"Check (unverified): {question} "
                    "Use the same public entry point, input/configuration and expected/actual result; "
                    "a broad passing suite or Claim replacement does not close this question."
                    + (f" [{', '.join(refs)}]" if refs else "")
                )
        specific = [
            items[0]
            + (
                f' {len(items) - 1} further open questions on {identity} are in inspect_brief(["contract_review"]).'
                if len(items) > 1
                else ""
            )
            for identity, items in questions.items()
        ]
        lines = []
        groups = {}
        # Concrete differing readings precede absent descriptions; newest within
        # a class. Group by requirement instead of five fragments of one clause.
        pending = [
            (check, req, quote, relation)
            for check in reversed(checks)
            for req, quote, relation in check.items
            if relation in {"not_stated", "reading_differs"}
        ]
        pending.sort(key=lambda row: row[3] != "reading_differs")
        seen = set()
        for check, req, quote, relation in pending:
            key = check.requirement_id, " ".join(req.split())
            if check.requirement_id in met or check.requirement_id in questions:
                continue
            # A broad clause resolution must not close a more specific question.
            if any(q_req == req for q_req, _ in check.questions):
                continue
            if key in seen or resolved.get(key, 0) > check.checked_sequence:
                continue
            seen.add(key)
            groups.setdefault(check.requirement_id, []).append((check, req, quote, relation))
        for rid, items in groups.items():
            # Full clauses/observations remain available through inspection.
            selected = items[:2]
            expected = "; ".join(f'"{req}"' for _, req, _, _ in selected)
            observed = []
            refs = []
            for check, _req, quote, _relation in selected:
                claim = records.get(check.claim_id)
                current = active.get(check.claim_id)
                historical = current is None or current.statement != check.claim_statement
                observed.append(
                    f"{check.claim_id} (recorded{', now changed/inactive' if historical else ''}): "
                    f'"{statement_excerpt(quote or check.claim_statement, _CHECK_QUOTE)}"'
                )
                if claim and claim.statement == check.claim_statement:
                    refs.extend(claim.evidence_refs)
            more = f" {len(items) - 2} further clauses remain in the recorded comparisons." if len(items) > 2 else ""
            lines.append(
                f"{rid}: Requirement: {expected}. Recorded observation: {'; '.join(dict.fromkeys(observed))}. "
                "Check: compare the same input/configuration and expected versus actual public result; "
                "inspect the cited evidence, then run a focused check or give a contract-backed explanation. "
                "For self-written or changed tests, cite the original contract for the expected value; "
                "a green test alone cannot establish that expectation. Pending until that condition is checked; "
                f"Claim replacement or another passing suite does not resolve it.{more}"
                + (f" [{', '.join(dict.fromkeys(refs))}]" if refs else "")
            )
        current = [f"{rid}: {action}" for rid, action in actions.items()]
        return tuple((current + specific + current_tensions + lines + historical_tensions)[:5])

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
                and goal.description.strip()
                and any(ref.startswith("R") for ref, _ in requirement_entries(goal))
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
            if require_extraction and extraction is None:
                raise ValueError(
                    "Brief requirement refresh failed; previous contract retained. Retry requirements update."
                )
            # The model reconciles the complete ordered dialogue. Regex recovery
            # may only restore wording from the newest message, not revive a
            # temporary restriction that the user has explicitly superseded.
            fallback_input = user_messages[-1] if len(user_messages) > 1 else issue
            goal = generate_issue_layer(fallback_input, extraction=extraction, extraction_fallback=extraction is None)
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
            self._extracted_input = extraction_input if extraction is not None else None
            self._pending_contract = issue if extraction is None else ""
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
        return self.claims.snapshot_for_review(
            frozenset(evidence_id(item.sequence) for item in self.evidence.snapshot() if item.sequence > processed),
            repo_path=self._repo_path(),
        )

    def current_claims(self):
        """The claim view the Brief and the review show, assessed statuses included."""
        return self._current_claims()

    def _brief(self, phase: str = "") -> str:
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
                )
            except Exception as exc:
                logger.warning("Task contract recovery deferred: %s", safe_failure(exc))
                return
            goal = generate_issue_layer(self._pending_contract, extraction=extraction)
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
