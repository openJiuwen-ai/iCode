"""Brief module navigation, inline content and optional record details."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import ClassVar

from rich.text import Text
from textual import on
from textual.app import ComposeResult
from textual.containers import Horizontal, Vertical, VerticalScroll
from textual.widgets import Button, OptionList, Static

from chrys.app.tui.binding_display import CLOSE_BINDING, localized_binding
from chrys.app.tui.screens.dialogs.base import BaseDialog
from chrys.app.tui.util.source_text import sanitize_source_text
from chrys.foundation.i18n import MessageDef, msg
from chrys.foundation.i18n.formatting import format_message

from .commands import BriefStatus, status_counts
from .details import DetailEntry, DetailLauncher, DetailScreen, EntryList
from .presentation import brief_entries, section_legend
from .zones import BriefZones, ZoneSpec

_TITLE = msg("brief.status.title", fallback="Brief status")
_READ_ONLY = msg("brief.status.read_only", fallback="Read-only snapshot · No maintenance or Brief delivery.")
_EMPTY = msg("brief.status.empty", fallback="No records yet.")
_MAINTAIN = msg("brief.status.maintain", fallback="Update Brief")
_PREVIEW = msg("brief.status.preview", fallback="Brief & History")
_GOAL = msg("brief.status.goal", fallback="Goal")
_REQUIREMENTS = msg("brief.status.requirements", fallback="Requirements")
_CONSTRAINTS = msg("brief.status.constraints", fallback="Constraints")
_CLAIMS = msg("brief.status.claims", fallback="Claims")
_TENSIONS = msg("brief.status.tensions", fallback="Tensions")
_WEAK_COVERAGE = msg("brief.status.weak_coverage", fallback="Weak coverage")
_EVIDENCE_STATUS = msg("brief.status.evidence_status", fallback="Evidence status")
_GROUPS = (
    ("goal", _GOAL),
    ("requirements", _REQUIREMENTS),
    ("constraints", _CONSTRAINTS),
    ("claims", _CLAIMS),
    ("tensions", _TENSIONS),
    ("attention", _WEAK_COVERAGE),
    ("freshness", _EVIDENCE_STATUS),
)


def text(message: MessageDef) -> str:
    return format_message(message.bind())


def literal(value: str) -> Text:
    return Text(sanitize_source_text(value))


class BriefStatusDialog(BaseDialog[None]):
    BINDINGS: ClassVar[list] = [localized_binding("escape", "dismiss", CLOSE_BINDING)]
    DEFAULT_CSS = """
    BriefStatusDialog { align: center middle; }
    BriefStatusDialog > Vertical {
        width: 95%; max-width: 150; height: 90%; border: round $primary;
        background: $surface; padding: 0 2;
    }
    BriefStatusDialog Static { height: auto; }
    BriefStatusDialog #brief-status-title { text-style: bold; }
    BriefStatusDialog .brief-note { color: $text-muted; }
    BriefStatusDialog #brief-summary { height: auto; color: $text-muted; }
    BriefStatusDialog #brief-summary:focus { text-style: bold; }
    BriefStatusDialog #brief-actions { height: 1; margin-top: 1; }
    BriefStatusDialog #brief-actions Button {
        width: auto; min-width: 6; height: 1; min-height: 1; border: none; padding: 0 1; margin-right: 1;
    }
    BriefStatusDialog #brief-goal-scroll { height: 1fr; overflow-x: hidden; }
    BriefStatusDialog #brief-goal-body { height: auto; }
    """

    def __init__(
        self,
        snapshot: BriefStatus,
        *,
        on_maintain: Callable[[], None] | None = None,
        refresh: Callable[[], BriefStatus] | None = None,
        load_briefs: Callable[[], tuple[tuple[int, str], ...]] | None = None,
    ) -> None:
        super().__init__()
        self.snapshot = snapshot
        self.on_maintain = on_maintain
        self.load_snapshot = refresh
        self.load_briefs = load_briefs
        self.groups, self.lookup = self._projection()

    def _projection(self):
        snapshot = self.snapshot
        return brief_entries(
            replace(snapshot.goal_state, description=snapshot.goal),
            snapshot.claim_snapshot,
            snapshot.evidence_records,
            review_only=snapshot.review_only,
        )

    def _group_widgets(self, key: str):
        if key == "goal":
            yield VerticalScroll(Static(id="brief-goal-body"), id="brief-goal-scroll")
            return
        yield Static(id=f"brief-{key}-legend", classes="brief-note")
        yield EntryList(id=f"brief-{key}-list")
        yield Static(text(_EMPTY), id=f"brief-{key}-empty")

    def compose(self) -> ComposeResult:
        with Vertical():
            yield Static(text(_TITLE), id="brief-status-title")
            yield Static(text(_READ_ONLY), classes="brief-note")
            yield BriefZones(
                tuple(ZoneSpec(key, text(title), lambda key=key: self._group_widgets(key)) for key, title in _GROUPS),
                initially_open="goal",
            )
            yield DetailLauncher(id="brief-summary")
            with Horizontal(id="brief-actions"):
                yield Button(
                    text(_MAINTAIN),
                    id="brief-maintain",
                    variant="primary",
                    compact=True,
                    disabled=self.on_maintain is None,
                )
                yield Button(text(_PREVIEW), id="brief-preview", compact=True)
                yield Button(text(CLOSE_BINDING), id="brief-close", compact=True)

    def on_mount(self) -> None:
        self._show_snapshot()

    def on_screen_resume(self) -> None:
        # Preserve expanded group, selection and scroll when a detail closes.
        # Refresh only from the read-only adapter, never flush observations here.
        if self.is_mounted and self.load_snapshot:
            self.snapshot = self.load_snapshot()
            self.groups, self.lookup = self._projection()
            self._show_snapshot()

    def _show_snapshot(self) -> None:
        for key, _ in _GROUPS:
            entries = self.groups[key]
            if key == "goal":
                self.query_one("#brief-goal-body", Static).update(entries[0].body_text() if entries else text(_EMPTY))
                continue
            legend = self.query_one(f"#brief-{key}-legend", Static)
            explanation = section_legend(key, self.snapshot.claim_snapshot, review_only=self.snapshot.review_only)
            key_text = literal(explanation)
            if explanation.startswith("Key:"):
                key_text.stylize("bold", 0, 4)
            legend.update(key_text)
            legend.display = bool(explanation)
            listing = self.query_one(f"#brief-{key}-list", EntryList)
            listing.set_entries(entries)
            listing.display = bool(entries)
            self.query_one(f"#brief-{key}-empty").display = not entries
        self.query_one(BriefZones).update_counts({key: len(entries) for key, entries in self.groups.items()})
        s = self.snapshot
        self.query_one("#brief-summary", DetailLauncher).update(
            literal(
                f"{status_counts(s)}\n{s.phase} · Unprocessed evidence: {s.pending_evidence} · Queued observations: {s.queued_observations} · Revision: {s.revision}"
            )
        )
        self.query_one("#brief-maintain", Button).disabled = self.on_maintain is None or s.phase in {"busy", "paused"}

    @on(OptionList.OptionSelected)
    def inspect_entry(self, event: OptionList.OptionSelected) -> None:
        if not isinstance(event.option_list, EntryList) or not event.option.id:
            return
        event.stop()
        self.app.push_screen(
            DetailScreen(event.option_list.entries, event.option.id, self.lookup, revision=self.snapshot.revision)
        )

    def _show_text(self, identity: str, title: str, body: str) -> None:
        entry = DetailEntry(identity, title, "", sanitize_source_text(body))
        self.app.push_screen(DetailScreen((entry,), identity, {identity: entry}, revision=self.snapshot.revision))

    @on(DetailLauncher.Selected)
    def inspect_progress(self, event: DetailLauncher.Selected) -> None:
        event.stop()
        s = self.snapshot
        self._show_text(
            "progress",
            "Maintenance status",
            f"Phase: {s.phase}\nPending evidence: {s.pending_evidence}\nQueued observations: {s.queued_observations}\nProcessed through: {s.processed_evidence}\nTrigger: {s.reason or '—'}\nEvidence steps remaining: {s.remaining_steps}\nLast error: {s.error or '—'}\n\nViewing never processes queued observations or validates code.",
        )

    @on(Button.Pressed, "#brief-preview")
    def preview(self, event: Button.Pressed) -> None:
        event.stop()
        try:
            archives = self.load_briefs() if self.load_briefs else ()
        except OSError, ValueError:
            self.app.notify("Saved Brief history could not be read safely.", severity="warning")
            archives = ()
        entries = tuple(
            DetailEntry(
                f"brief-{revision}",
                "Historical Brief",
                "",
                body,
                context=f"Saved revision {revision} · Not a delivery receipt"
                + (
                    " · Original compact snapshot; omitted text was not saved"
                    if "[Goal & Claims — compact reminder]" in body
                    else ""
                ),
            )
            for revision, body in archives
        )
        current = DetailEntry(
            "brief-current",
            "Current Brief preview",
            "",
            self.snapshot.brief or text(_EMPTY),
            context=f"Current snapshot rev {self.snapshot.revision} · Not a delivery receipt",
        )
        entries += (current,)
        self.app.push_screen(DetailScreen(entries, current.id, {entry.id: entry for entry in entries}))

    @on(Button.Pressed, "#brief-maintain")
    def maintain(self, event: Button.Pressed) -> None:
        event.stop()
        if self.on_maintain:
            self.on_maintain()

    @on(Button.Pressed, "#brief-close")
    def close_status(self, event: Button.Pressed) -> None:
        event.stop()
        self.dismiss()
