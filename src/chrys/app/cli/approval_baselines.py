# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Extract and manage personalized approval rules with an iCode model profile."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from dataclasses import asdict
from typing import TYPE_CHECKING

from chrys.app.cli.launch_cwd import resolve_workspace_selector
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.config.settings import resolve_sessions_dir
from chrys.foundation.errors import format_exception_diagnostic
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import secure_open_owner_verified_binary
from chrys.foundation.util.session_ids import normalized_session_id, session_short_id
from chrys.orchestration.startup import bootstrap_runtime
from chrys.service.approval.baselines import BaselineStore
from chrys.service.approval.session_learning import learn_examples, saved_examples

if TYPE_CHECKING:
    from pathlib import Path


def _saved_session(config_dir: Path, selector: str) -> tuple[Path, str]:
    selected = normalized_session_id(selector)
    if selected is None:
        raise ValueError("Expected a full or short iCode session ID")
    sessions = resolve_sessions_dir(config_dir, create=False)
    folder = sessions / session_short_id(selected)
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Unknown session")
    return folder, selected


def _scope_session_id(config_dir: Path, selector: str) -> str:
    folder, selected = _saved_session(config_dir, selector)
    with secure_open_owner_verified_binary(folder / "session.json") as handle:
        recorded = json.load(handle)["meta"]["session_id"]
    full = normalized_session_id(recorded)
    if full is None or selected not in {full, session_short_id(full)}:
        raise ValueError("Session ID differs from saved history")
    return full


async def _learn(config_dir: Path, store: BaselineStore, args: argparse.Namespace) -> int:
    from chrys.service.profiles.models.registry import ModelProfileRegistry

    registry = ModelProfileRegistry()
    registry.load_profiles(config_dir / "models")
    profile = registry.get(args.model)
    if profile is None:
        raise ValueError("Unknown iCode model profile ID")
    folder, selected = _saved_session(config_dir, args.session)
    examples = await asyncio.to_thread(saved_examples, config_dir, folder, selected)
    withdrawals = 0

    def record_withdrawals(count: int) -> None:
        nonlocal withdrawals
        withdrawals = count

    try:
        result = await learn_examples(examples, store, profile, args.anchors, on_withdrawals=record_withdrawals)
    except Exception as exc:
        sys.stderr.write(f"Could not complete approval learning. {format_exception_diagnostic(exc, max_chars=300)}\n")
        if withdrawals:
            sys.stderr.write(
                f"Processed {withdrawals} withdrawal record(s), including any previously applied. "
                f"Check current rules with '{APP_COMMAND} approval baseline list'.\n"
            )
        return 1
    if result.missing:
        sys.stdout.write(f"Skipped {result.missing} approval record(s) with unavailable original user guidance.\n")
    if not result.examples:
        sys.stdout.write("No supported approval evidence in this session.\n")
        return 0
    sys.stdout.write(
        f"Recognized {withdrawals} withdrawal record(s), including any previously processed. "
        "Check rule states with 'approval baseline list'. If a request was ambiguous, "
        "use 'approval baseline revoke RULE_ID' directly.\n"
    )
    sys.stdout.write(
        f"Validated {result.suggestions} baseline suggestion(s); use 'approval baseline list' to inspect current states.\n"
    )
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog=f"{APP_COMMAND} approval baseline",
        description=(
            "Learning proposes rules for review and processes recorded withdrawals. "
            "Use activate to grant permission. For immediate withdrawal use revoke RULE_ID, "
            "optionally with --session SESSION_ID."
        ),
    )
    actions = parser.add_subparsers(dest="action")
    actions.add_parser("list", help="Show rules, states, regex and evidence as JSON")
    for action in ("activate", "revoke"):
        sub = actions.add_parser(action, help=f"{action.title()} one rule by ID")
        sub.add_argument("id")
        target = sub.add_mutually_exclusive_group()
        target.add_argument("--session", help="Apply this decision only to the selected saved session")
        if action == "activate":
            sub.add_argument(
                "--selector", help="Explicitly authorize a direct-child suffix covering this exact candidate"
            )
            target.add_argument(
                "--workspace", help="Bind a legacy rule to a workspace by name or ID when activating it"
            )
    collect = actions.add_parser("learn", help="Propose candidates and apply recorded withdrawals from a saved session")
    collect.add_argument("--session", required=True)
    collect.add_argument("--model", required=True, help="An existing iCode model profile ID")
    collect.add_argument("--anchors", choices=("query", "call", "both"), default="both")
    args = parser.parse_args(argv)
    bootstrap_runtime(configure_stdio=True, setup_telemetry=False)
    config_dir = get_platform().config_dir
    store = BaselineStore(config_dir)
    try:
        if reason := store.pause_reason():
            sys.stderr.write(f"{reason}\n")
        if args.action == "learn":
            return asyncio.run(_learn(config_dir, store, args))
        session = None
        if args.action in {"activate", "revoke"} and args.session is not None:
            session = _scope_session_id(config_dir, args.session)
        if args.action == "revoke":
            rule = store.revoke(args.id, session_id=session)
            sys.stdout.write(
                f"Revoked {rule.id} ({rule.scope}) for {rule.operation} {rule.selector}. Other grants may still apply.\n"
            )
        elif args.action == "activate":
            workspace = None
            if args.workspace is not None:
                workspace, _ = resolve_workspace_selector(args.workspace)
            rule = store.activate(args.id, bind_workspace=workspace, session_id=session, selector=args.selector)
            sys.stdout.write(f"Activated {rule.id} ({rule.scope}) for {rule.operation} {rule.selector}.\n")
        else:
            sys.stdout.write(
                json.dumps(
                    [
                        {
                            "id": r.id,
                            "scope": r.scope,
                            **asdict(r),
                            "inference_types": r.inference_types,
                            "generalization": r.generalization,
                            "details": [asdict(e) for e in r.review_evidence()],
                            "candidate_withdrawal": r.candidate_withdrawal._asdict()
                            if r.candidate_withdrawal
                            else None,
                            "shared_counterexamples": [sample._asdict() for sample in conflicts],
                            "shared_counterexample_count": count,
                        }
                        for r, conflicts, count in store.review()
                    ],
                    ensure_ascii=True,
                    indent=2,
                )
                + "\n"
            )
        return 0
    except (ValueError, TypeError, OSError, KeyError, RecursionError) as error:
        sys.stderr.write(f"Could not process approval baselines: {error}\n")
        return 1
