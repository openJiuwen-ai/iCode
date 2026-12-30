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
    if not isinstance(saved, dict) or type(saved.get("version")) is not int or saved["version"] != 1:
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


def _verified_core(saved: dict) -> dict:
    """Check the envelope and its references without importing iCode or executing session code."""
    envelope = saved.get("core", {})
    if envelope is None:
        return {}
    if not isinstance(envelope, dict):
        raise ValueError("Invalid Brief state")
    core = envelope.get("brief")
    if core is None:
        return {}
    if not isinstance(core, dict) or type(core.get("schema_version")) is not int or core["schema_version"] != 1:
        raise ValueError("Unknown Brief schema")
    claims = core.get("claims")
    evidence = core.get("evidence")
    if not isinstance(claims, dict) or not isinstance(evidence, list) or not isinstance(core.get("goal"), dict):
        raise ValueError("Invalid Brief payload")
    rows = claims.get("claims", [])
    state = claims.get("state", {})
    if not isinstance(rows, list) or not isinstance(state, dict):
        raise ValueError("Invalid Brief claims")
    ids = {row.get("id") for row in rows if isinstance(row, dict) and isinstance(row.get("id"), str)}
    if len(ids) != len(rows):
        raise ValueError("Invalid Brief claim IDs")
    seq = [item.get("sequence") for item in evidence if isinstance(item, dict)]
    if len(seq) != len(evidence) or any(type(n) is not int or n < 1 for n in seq) or seq != sorted(set(seq)):
        raise ValueError("Invalid Brief evidence")
    cursor = state.get("processed_evidence_seq", 0)
    if type(cursor) is not int or not 0 <= cursor <= (seq[-1] if seq else 0):
        raise ValueError("Invalid Brief evidence cursor")
    refs = {f"E-{n:03d}" for n in seq}

    def check(values, known):
        if not isinstance(values, list) or any(not isinstance(v, str) or v not in known for v in values):
            raise ValueError("Invalid Brief references")

    check(state.get("active_ids", []), ids)
    for row in rows:
        check(row.get("evidence_refs", []), refs)
        check(row.get("supporting_claim_ids", []), ids)
        check(row.get("conflicts_with", []), ids)
    return core


def snapshot(session: Path) -> dict:
    saved = _find_checkpoint(session)
    delivery = saved.get("delivery", {})
    latest = delivery.get("latest") or {}
    core = _verified_core(saved)
    state = core.get("claims", {}).get("state", {})
    pending = dict.fromkeys(core.get("assessment_errors", {}), False)
    pending.update(state.get("pending_status_checks", {}))
    for key, row in state.get("requirement_status", {}).items():
        if row.get("expired") or row.get("needs_assessment"):
            pending[key] = row.get("expired") or pending.get(key, False)
    return {
        "goal": core.get("goal", {}).get("description", ""),
        "processed_evidence": state.get("processed_evidence_seq", 0),
        "revision": state.get("revision", 0),
        "queued_observations": len(saved.get("pending", [])),
        "deferred": saved.get("standalone_pending_maintenance"),
        "pending_delivery": latest.get("sequence", 0) > delivery.get("requested_sequence", 0),
        "retry_through_seq": saved.get("retry_through_seq"),
        "maintenance_error": state.get("last_maintenance_error", ""),
        "contract_error": core.get("contract_error", ""),
        "assessment_errors": core.get("assessment_errors", {}),
        "pending_review": {key: "support_lost" if lost else "new_evidence" for key, lost in pending.items()},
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
