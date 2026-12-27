# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Cross-session token usage and speed reporting for the Chrys CLI."""

from __future__ import annotations

import argparse
import errno
import json
import stat
import sys
from datetime import date, timedelta
from pathlib import Path
from typing import Any, Final, Literal

from rich.table import Table
from rich.text import Text

from chrys.app.cli import display, headless
from chrys.app.cli.profiles import profile_workdir
from chrys.app.parsing import SanitizingArgumentParser
from chrys.app.tui.util.formatting import format_compact_count
from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.config.warnings import settings_warning_events
from chrys.foundation.platform import get_platform
from chrys.foundation.trajectory.envelope import ActorRole
from chrys.orchestration.startup import bootstrap_runtime
from chrys.service.analytics.usage_report import (
    UsageModelKey,
    UsageReport,
    UsageSummary,
    UsageTotals,
    load_usage_report,
    week_start,
)
from chrys.service.plugins.runtime import discover_profiles
from chrys.service.profiles.file_scan import unreadable_notes
from chrys.service.profiles.models.registry import ModelProfileRegistry
from chrys.service.state.store import JsonFileStateStore

RangePreset = Literal["today", "week", "month", "30d", "all"]
GroupBy = Literal["model", "profile", "source", "workdir"]

_RANGE_CHOICES: Final[tuple[RangePreset, ...]] = ("today", "week", "month", "30d", "all")
_GROUP_CHOICES: Final[tuple[GroupBy, ...]] = ("model", "profile", "source", "workdir")
_DEFAULT_RANGE: Final[RangePreset] = "30d"
_DEFAULT_GROUP: Final[GroupBy] = "model"
_JSON_VERSION: Final = 1

_SOURCE_LABELS: Final[dict[str, str]] = {
    ActorRole.MAIN: "Main agent",
    ActorRole.SUB_AGENT: "Sub-agent",
    ActorRole.WORKFLOW_NODE: "Workflow node",
    ActorRole.APPROVAL_JUDGE: "Approval judge",
    ActorRole.COMPACTION: "Compaction",
    ActorRole.TITLE_GEN: "Session titles",
    ActorRole.COMPLETER: "Last Words",
    ActorRole.EXTENSION: "Extensions",
    ActorRole.SIDE_QUESTION: "Side questions",
}
_GROUP_HEADERS: Final[dict[GroupBy, str]] = {
    "model": "Model",
    "profile": "Profile",
    "source": "Source",
    "workdir": "Working directory",
}


def build_parser() -> argparse.ArgumentParser:
    """Build the ``icode usage`` argument parser."""
    parser = SanitizingArgumentParser(
        prog=f"{APP_COMMAND} usage",
        description=f"Show token usage, cache hit rate, and streaming speed across saved {APP_DISPLAY_NAME} sessions.",
        add_help=False,
    )
    parser.add_argument(
        "-h", "--help", action="help", default=argparse.SUPPRESS, help="Show this help message and exit"
    )
    parser.add_argument(
        "--range",
        dest="range_preset",
        choices=_RANGE_CHOICES,
        default=None,
        help="Date window preset: today, week, month, 30d (default), or all",
    )
    parser.add_argument(
        "--since",
        metavar="YYYY-MM-DD",
        default=None,
        help="Include calls on or after this local date (cannot be combined with --range)",
    )
    parser.add_argument(
        "--until",
        metavar="YYYY-MM-DD",
        default=None,
        help="Include calls on or before this local date (cannot be combined with --range)",
    )
    parser.add_argument(
        "--group",
        choices=_GROUP_CHOICES,
        default=_DEFAULT_GROUP,
        help="Group breakdown rows by model (default), profile, source, or workdir",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON output")
    return parser


def _parse_iso_date(raw: str, flag: str, parser: argparse.ArgumentParser) -> date:
    try:
        parsed = date.fromisoformat(raw)
        if parsed.isoformat() != raw:
            raise ValueError(raw)
        return parsed
    except ValueError:
        parser.error(f"{flag} expects an ISO date in YYYY-MM-DD format, got {raw!r}")


def _resolve_date_bounds(
    report: UsageReport,
    *,
    range_preset: RangePreset | None,
    since: date | None,
    until: date | None,
) -> tuple[date, date]:
    today = report.today
    if since is not None and until is not None:
        return since, until
    if since is not None:
        return since, max(since, today)
    if until is not None:
        start = min(report.first_day, until) if report.first_day is not None else until
        return start, until

    preset = range_preset or _DEFAULT_RANGE
    if preset == "today":
        return today, today
    if preset == "week":
        return week_start(today), today
    if preset == "month":
        return today.replace(day=1), today
    if preset == "30d":
        return today - timedelta(days=29), today
    return min(report.first_day or today, today), today


def _profile_label(profile_id: str, report: UsageReport) -> str:
    name = report.profile_names.get(profile_id, "")
    return display.one_line(name) if name else "Other profiles"


def _model_label(key: UsageModelKey, report: UsageReport) -> str:
    model = display.one_line(key.model) if key.model else "Unknown model"
    if key.profile is None:
        return model
    return f"{model} · {_profile_label(key.profile, report)}"


def _source_label(source: str) -> str:
    return _SOURCE_LABELS.get(source) or (display.one_line(source) if source else "Unknown source")


def _workdir_label(workdir: str) -> str:
    return display.one_line(workdir) if workdir else "Other working directories"


def _row_entries(
    summary: UsageSummary,
    report: UsageReport,
    group: GroupBy,
) -> list[tuple[str, dict[str, Any], UsageTotals]]:
    if group == "model":
        ranked_models = sorted(
            summary.models.items(),
            key=lambda item: (-item[1].new_tokens, -item[1].calls, item[0].model, item[0].profile or ""),
        )
        return [
            (
                _model_label(key, report),
                {
                    "label": _model_label(key, report),
                    "model": key.model,
                    **(
                        {
                            "profile_id": key.profile,
                            "profile_name": display.one_line(report.profile_names.get(key.profile, "")),
                        }
                        if key.profile is not None
                        else {}
                    ),
                },
                totals,
            )
            for key, totals in ranked_models
        ]
    if group == "profile":
        ranked = sorted(summary.profiles.items(), key=lambda item: (-item[1].new_tokens, -item[1].calls, item[0]))
        return [
            (
                _profile_label(profile_id, report),
                {
                    "label": _profile_label(profile_id, report),
                    "profile_id": profile_id,
                    "profile_name": display.one_line(report.profile_names.get(profile_id, "")),
                },
                totals,
            )
            for profile_id, totals in ranked
        ]
    if group == "source":
        ranked = sorted(summary.sources.items(), key=lambda item: (-item[1].new_tokens, -item[1].calls, item[0]))
        return [
            (
                _source_label(source),
                {"label": _source_label(source), "source": display.one_line(source)},
                totals,
            )
            for source, totals in ranked
        ]
    ranked = sorted(summary.workdirs.items(), key=lambda item: (-item[1].new_tokens, -item[1].calls, item[0]))
    return [
        (
            _workdir_label(workdir),
            {"label": _workdir_label(workdir), "workdir": workdir},
            totals,
        )
        for workdir, totals in ranked
    ]


def _totals_payload(totals: UsageTotals) -> dict[str, Any]:
    return {
        "calls": totals.calls,
        "failed": totals.failed,
        "unreported": totals.unreported,
        "new_tokens": totals.new_tokens,
        "new_input": totals.new_input,
        "cache_read": totals.cache_read,
        "output": totals.output,
        "duration_ms": totals.duration_ms,
        "cache_hit": round(totals.cache_hit, 4) if totals.cache_hit is not None else None,
        "speed_tps": round(totals.speed, 2) if totals.speed is not None else None,
    }


def _format_hit(cache_hit: float | None) -> str:
    return f"{cache_hit * 100:.0f}%" if cache_hit is not None else "-"


def _format_speed(speed: float | None) -> str:
    return f"{speed:.1f} tok/s" if speed is not None else "-"


def _open_sessions_store(sessions_dir: Path) -> JsonFileStateStore | None:
    try:
        stat_result = sessions_dir.stat()
    except FileNotFoundError:
        if sessions_dir.is_symlink():
            raise
        return None
    if not stat.S_ISDIR(stat_result.st_mode):
        raise NotADirectoryError(errno.ENOTDIR, "Sessions path is not a directory", str(sessions_dir))
    return JsonFileStateStore(sessions_dir)


def _load_report() -> UsageReport:
    bootstrap = bootstrap_runtime(configure_stdio=True, setup_telemetry=False)
    warnings = [
        f"Warning: {warning.message}\n" for warning in (*bootstrap.warnings, *settings_warning_events(bootstrap.loaded))
    ]
    model_registry = ModelProfileRegistry()
    profile_dir, profile_scan = model_registry.read_profiles()
    model_registry.install_profiles(profile_dir, profile_scan)
    if profile_notes := unreadable_notes(profile_scan, basenames=True):
        notes_text = ", ".join(display.one_line(str(note)) for note in profile_notes.values)
        warnings.append(
            f"Warning: skipped unreadable model profiles ({notes_text}); profile grouping may be incomplete.\n"
        )
    discover_profiles(profile_workdir(), None, model_registry)
    profile_names = {profile.id: profile.name for profile in model_registry.list_profiles()}
    sessions_dir = resolve_sessions_dir(get_platform().config_dir, create=False)
    store = _open_sessions_store(sessions_dir)
    report = load_usage_report(store, profile_names=profile_names)
    for line in warnings:
        sys.stderr.write(line)
    return report


def _print_report(
    summary: UsageSummary,
    report: UsageReport,
    *,
    start: date,
    end: date,
    group: GroupBy,
) -> None:
    console = display.stdout_console()
    total = summary.total
    if total.calls == 0:
        console.print(f"No model calls recorded ({start.isoformat()} to {end.isoformat()}).")
        return

    kpi_parts = [
        f"Range: {start.isoformat()}..{end.isoformat()}",
        f"New: {format_compact_count(total.new_tokens)}",
        f"Input: {format_compact_count(total.new_input)}",
        f"Output: {format_compact_count(total.output)}",
        f"Cached: {format_compact_count(total.cache_read)}",
        f"Hit: {_format_hit(total.cache_hit)}",
        f"TPS: {_format_speed(total.speed)}",
        f"Calls: {total.calls}",
    ]
    if total.failed:
        kpi_parts.append(f"Failed: {total.failed}")
    if total.unreported:
        kpi_parts.append(f"Unreported: {total.unreported}")
    console.print(Text("  |  ".join(kpi_parts)))

    table = Table(box=None, show_edge=False, pad_edge=False)
    table.add_column(_GROUP_HEADERS[group], no_wrap=False, overflow="fold")
    table.add_column("New", justify="right", no_wrap=True)
    table.add_column("Cached", justify="right", no_wrap=True)
    table.add_column("Hit", justify="right", no_wrap=True)
    table.add_column("TPS", justify="right", no_wrap=True)
    table.add_column("Calls", justify="right", no_wrap=True)

    for label, _meta, totals in _row_entries(summary, report, group):
        table.add_row(
            Text(label),
            format_compact_count(totals.new_tokens),
            format_compact_count(totals.cache_read),
            _format_hit(totals.cache_hit),
            _format_speed(totals.speed),
            str(totals.calls),
        )
    console.print(table)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``icode usage``."""
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.range_preset is not None and (args.since is not None or args.until is not None):
        parser.error("--range cannot be combined with --since or --until")

    since = _parse_iso_date(args.since, "--since", parser) if args.since is not None else None
    until = _parse_iso_date(args.until, "--until", parser) if args.until is not None else None
    if since is not None and until is not None and since > until:
        parser.error(f"--since ({since.isoformat()}) must be on or before --until ({until.isoformat()})")

    headless.configure_logging()
    try:
        report = _load_report()
    except OSError as exc:
        headless.write_error(
            f"Could not read usage sessions: {headless.exception_message(exc)}",
            as_json=args.json,
            code="usage_read_failed",
        )
        return 1
    start, end = _resolve_date_bounds(
        report,
        range_preset=args.range_preset,
        since=since,
        until=until,
    )
    summary = report.summarize(start, end)
    group: GroupBy = args.group

    if report.unreadable_logs:
        noun = display.counted(report.unreadable_logs, "session log")
        sys.stderr.write(f"Warning: skipped {noun} that could not be read.\n")

    if args.json:
        rows = [{**meta, **_totals_payload(totals)} for _label, meta, totals in _row_entries(summary, report, group)]
        payload = {
            "version": _JSON_VERSION,
            "range": {"start": start.isoformat(), "end": end.isoformat()},
            "group": group,
            "total": _totals_payload(summary.total),
            "rows": rows,
            "unreadable_logs": report.unreadable_logs,
        }
        sys.stdout.write(json.dumps(payload, indent=2, ensure_ascii=True) + "\n")
        return 0

    _print_report(summary, report, start=start, end=end, group=group)
    return 0
