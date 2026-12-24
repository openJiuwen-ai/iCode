"""Show a saved Brief session without importing iCode or running a model."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _checkpoint(directory: Path) -> dict:
    document = json.loads((directory / "session.json").read_text(encoding="utf-8"))
    if not isinstance(document, dict) or document.get("format") != "brief-session-v1":
        raise ValueError("Unknown Brief checkpoint")
    saved = document["state"]
    if saved.get("version") != 1:
        raise ValueError("Unknown Brief checkpoint")
    return saved


def _find_checkpoint(session: Path) -> dict:
    data = session / "extension-data"
    if not data.is_dir():
        return _checkpoint(session)
    # A managed partition name is opaque. Never pick a checkpoint by modification time.
    found = None
    managed = data / ".managed"
    candidates = [data / "brief"]
    if managed.is_dir() and not managed.is_symlink():
        candidates.extend(managed.iterdir())
    for directory in candidates:
        if directory.is_symlink() or (directory / "session.json").is_symlink():
            continue
        try:
            saved = _checkpoint(directory)
        except OSError, ValueError, KeyError, TypeError, AttributeError:
            continue
        if found is not None:
            raise ValueError("Multiple Brief checkpoints. Pass the specific Brief data directory.")
        found = saved
    if found is None:
        raise ValueError("No readable Brief checkpoint in this session.")
    return found


def snapshot(session: Path) -> dict:
    saved = _find_checkpoint(session)
    delivery = saved.get("delivery", {})
    latest = delivery.get("latest") or {}
    core = (saved.get("core") or {}).get("brief", {})
    if core is None:
        core = {}
    state = core.get("claims", {}).get("state", {})
    return {
        "goal": core.get("goal", {}).get("description", ""),
        "processed_evidence": state.get("processed_evidence_seq", 0),
        "revision": state.get("revision", 0),
        "queued_observations": len(saved.get("pending", [])),
        "deferred": saved.get("standalone_pending_maintenance"),
        "pending_delivery": latest.get("sequence", 0) > delivery.get("requested_sequence", 0),
        "retry_through_seq": saved.get("retry_through_seq"),
        "maintenance_error": state.get("last_maintenance_error", ""),
        "pending_review": {
            key: "support_lost" if lost else "new_evidence"
            for key, lost in state.get("pending_status_checks", {}).items()
        },
        "assessments": {
            key: "expired" if item.get("expired") else item["status"]
            for key, item in state.get("requirement_status", {}).items()
        },
        "brief": latest.get("text", ""),
        "has_brief": bool(latest.get("text")),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path, help="iCode session directory or a specific Brief data directory")
    try:
        json.dump(snapshot(parser.parse_args().session), sys.stdout, indent=2, ensure_ascii=False)
        sys.stdout.write("\n")
    except ValueError as exc:
        parser.error(str(exc))
    except OSError, KeyError, TypeError, AttributeError:
        parser.error("Cannot read a Brief snapshot for this session.")
