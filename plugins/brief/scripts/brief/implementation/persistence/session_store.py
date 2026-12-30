"""Brief-owned session checkpoint, using the existing secure artifact port."""

from __future__ import annotations

import errno
import json
import re
from copy import deepcopy
from pathlib import Path
from typing import Any
from uuid import uuid4

from ..ports import SessionArtifactStore
from ..state import STATE_KEY


class SessionStore:
    """Keep one authoritative checkpoint beside core Claims/Evidence artifacts.

    Only missing files mean a new session. Corrupt or unsafe files must not
    silently discard the task. No iCode history serializer is involved.
    """

    def __init__(self, directory: Path, artifacts: SessionArtifactStore) -> None:
        self.directory = directory
        self.artifacts = artifacts
        self.path = directory / "session.json"
        self.ledger = directory / "ledger"

    def switch_workspace(self) -> None:
        """Keep the prior checkpoint and raw results together, outside the new ledger."""
        previous = self._read(self.path)
        self.artifacts.write_text(self.ledger / "session.json", json.dumps(previous, ensure_ascii=False))
        self.ledger = self.directory / ("ledger-" + uuid4().hex)

    def _read(self, path: Path) -> Any:
        with self.artifacts.open_verified_binary(path) as stream:
            return json.load(stream)

    @staticmethod
    def _validate(state: Any) -> dict[str, Any]:
        if not isinstance(state, dict) or type(state.get("version")) is not int or state["version"] != 1:
            raise ValueError("Invalid Brief session state version")
        if state.get("core") is not None and not isinstance(state["core"], dict):
            raise ValueError("Invalid Brief core checkpoint")
        for key in ("pending", "user_inputs"):
            if not isinstance(state.get(key, []), list) or not all(
                isinstance(item, dict) for item in state.get(key, [])
            ):
                raise ValueError("Invalid Brief pending/input records")
        for item in state.get("user_inputs", []):
            if not isinstance(item.get("id"), str) or not isinstance(item.get("text"), str):
                raise ValueError("Invalid Brief original user input")
        return state

    def load(self) -> dict[str, Any] | None:
        try:
            document = self._read(self.path)
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                raise
            # Import the previously written diagnostic checkpoint once, without deleting it.
            try:
                return self._validate(self._read(self.directory / "tool-state.json"))
            except OSError as legacy_error:
                if legacy_error.errno != errno.ENOENT:
                    raise
                return None
        if not isinstance(document, dict) or document.get("format") != "brief-session-v1":
            raise ValueError("Invalid Brief session checkpoint format")
        state = self._validate(document.get("state"))
        name = state.get("ledger", "ledger")
        if not isinstance(name, str) or not re.fullmatch(r"ledger(?:-[0-9a-f]{32})?", name):
            raise ValueError("Invalid Brief ledger name")
        self.ledger = self.directory / name
        envelope = (state.get("core") or {}).get(STATE_KEY)
        if envelope is not None:
            if not isinstance(envelope, dict) or envelope.get("artifact_directory") != name:
                raise ValueError("Invalid Brief checkpoint artifact location")
            # The extension folder is copied on fork; references must follow that copy.
            envelope["artifact_directory"] = str(self.ledger)
        return state

    def save(self, state: dict[str, Any]) -> None:
        state = deepcopy(self._validate(state))
        if self.ledger.name != "ledger":
            state["ledger"] = self.ledger.name
        envelope = (state.get("core") or {}).get(STATE_KEY)
        if envelope is not None:
            if not isinstance(envelope, dict) or envelope.get("artifact_directory") != str(self.ledger):
                raise ValueError("Brief checkpoint belongs to a different artifact directory")
            envelope["artifact_directory"] = self.ledger.name
        payload = json.dumps({"format": "brief-session-v1", "state": state}, ensure_ascii=False)
        self.artifacts.write_text(self.path, payload)
