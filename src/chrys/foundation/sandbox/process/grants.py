# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Grants: which extra paths a scope may read or also write, and for how long.

The lifetimes, matching the events that change a scope's read set:

- ``call``: one exact path for the duration of one tool call ("only this
  time" in the dialog), revoked when the call ends;
- ``once``: one open of one exact file, then gone;
- ``turn``: until the scope's current turn ends;
- ``session``: until the session ends (persisted, so a restore keeps it);
- ``workdir``: every session in the same working directory (persisted).

A grant is for reading unless it says ``access="write"``, which also covers
reading; grants stored before writes were controlled carry no ``access`` and are
for reading. Grants are keyed by the scope key (the session id) and only ever
*add* paths; the floor is checked by the broker no matter what is stored here.
"""

from __future__ import annotations

import contextlib
import json
import math
import os
import threading
import time
import uuid
from collections.abc import Callable, Generator
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Literal

from chrys.foundation.sandbox.process.runtime import confine
from chrys.foundation.util.lock import FileLock

GrantKind = Literal["once", "call", "turn", "session", "workdir"]
GrantAccess = Literal["read", "write"]
_PERSISTED: tuple[GrantKind, ...] = ("session", "workdir")
_TEMPORARY: tuple[GrantKind, ...] = ("call", "turn", "once")
_FileSig = tuple[int, int, int, int] | None
_UNSET = object()


@dataclass(frozen=True)
class Grant:
    id: str
    kind: GrantKind
    path: str
    scope_key: str
    workdir_root: str
    created_at: float
    source: str = "user"
    access: GrantAccess = "read"

    @classmethod
    def from_record(cls, record: dict[str, Any]) -> Grant:
        """Check JSON field types before a record reaches the cache or CLI."""
        grant = cls(**record)
        fields = (grant.id, grant.path, grant.scope_key, grant.workdir_root, grant.source)
        if (
            not all(isinstance(field, str) for field in fields)
            or grant.kind not in _PERSISTED
            or grant.access not in ("read", "write")
            or type(grant.created_at) not in (int, float)
            or not math.isfinite(grant.created_at)
        ):
            raise ValueError("Invalid persisted grant fields")
        return grant


class GrantStoreBusy(TimeoutError):
    """The writer lock was unavailable before any part of the update ran."""


class GrantStore:
    """Thread-safe grant registry with JSON persistence for durable kinds."""

    def __init__(
        self, state_dir: Path | None, *, on_unreadable: Callable[[Path], None] | None = None, lock_timeout: float = 2
    ) -> None:
        self._lock_timeout = lock_timeout
        self._on_unreadable = on_unreadable
        # Reentrant: persisting a grant opens files, and open hooks may ask back.
        self._lock = threading.RLock()
        self._grants: dict[str, Grant] = {}
        self._turn_owners: dict[str, set[str]] = {}
        self._active_owners: dict[str, set[str]] = {}
        self._dir = state_dir
        self._session_sigs: dict[str, _FileSig] = {}
        self._workdir_sig: _FileSig | object = _UNSET

    # ------------------------------------------------------------ persistence

    def _session_file(self, scope_key: str) -> Path | None:
        if self._dir is None:
            return None
        safe = "".join(c for c in scope_key if c.isalnum() or c in "-_.") or "default"
        return self._dir / "sessions" / f"{safe}.json"

    def _workdir_file(self) -> Path | None:
        return None if self._dir is None else self._dir / "workdirs.json"

    def _read(self, path: Path) -> list[Grant]:
        """Read one complete file. Only a missing file means no grants."""
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []
        if not isinstance(raw, dict) or not isinstance(records := raw.get("grants"), list):
            raise ValueError(f"Invalid grant file: {path}")
        try:
            return [Grant.from_record(item) for item in records]
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(f"Invalid grant record in {path}") from exc

    def _read_available(self, path: Path) -> list[Grant] | None:
        """Readers may skip a damaged file. Writers must use the strict read under lock."""
        try:
            return self._read(path)
        except OSError, ValueError:
            if self._on_unreadable is not None:
                self._on_unreadable(path)
            return None

    def _write(self, path: Path | None, grants: list[Grant]) -> None:
        if path is None:
            return
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(json.dumps({"grants": [asdict(g) for g in grants]}, indent=2))
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise

    @contextlib.contextmanager
    def _file_lock(self, path: Path) -> Generator[None]:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock = FileLock(path.with_suffix(path.suffix + ".lock"), timeout=self._lock_timeout)
        try:
            lock.acquire()
        except TimeoutError as exc:
            raise GrantStoreBusy(str(exc)) from exc
        try:
            yield
        finally:
            lock.release()

    def _update_persisted_file(
        self, path: Path, mutator: Callable[[list[Grant]], list[Grant]]
    ) -> tuple[list[Grant], _FileSig]:
        """Return the written grants and their file version under the same lock."""
        with self._file_lock(path):
            current = self._read(path)
            updated = mutator(current)
            self._write(path, updated)
            return updated, self._file_sig(path)

    def _sync_memory_for_kind(self, kind: GrantKind, scope_key: str, grants: list[Grant]) -> None:
        """Align in-memory cache for *kind* with the merged on-disk file."""
        stale = [
            gid
            for gid, existing in self._grants.items()
            if existing.kind == kind and (kind == "workdir" or existing.scope_key == scope_key)
        ]
        for gid in stale:
            del self._grants[gid]
        for entry in grants:
            self._grants[entry.id] = entry

    def _file_sig(self, path: Path | None) -> _FileSig:
        if path is None:
            return None
        try:
            st = path.stat()
        except OSError:
            return None
        return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)

    def _sync_session(self, scope_key: str) -> None:
        path = self._session_file(scope_key)
        if path is None:
            return
        sig = self._file_sig(path)
        if scope_key in self._session_sigs and self._session_sigs[scope_key] == sig:
            return
        self._refresh_from_disk("session", scope_key, path, sig)

    def _sync_workdirs(self) -> None:
        path = self._workdir_file()
        if path is None:
            return
        sig = self._file_sig(path)
        if self._workdir_sig is not _UNSET and self._workdir_sig == sig:
            return
        self._refresh_from_disk("workdir", "", path, sig)

    def _refresh_from_disk(self, kind: GrantKind, scope_key: str, path: Path, sig: _FileSig) -> None:
        grants = self._read_available(path)
        if grants is None:
            # Drop unverified permissions and retry even if the file's
            # revision stays the same after a transient read failure.
            if kind == "workdir":
                self._workdir_sig = _UNSET
            else:
                self._session_sigs.pop(scope_key, None)
            self._sync_memory_for_kind(kind, scope_key, [])
            return
        self._sync_memory_for_kind(kind, scope_key, grants)
        self._record_sig(kind, scope_key, sig)

    def _ensure_loaded(self, scope_key: str) -> None:
        self._sync_session(scope_key)
        self._sync_workdirs()

    def _record_sig(self, kind: GrantKind, scope_key: str, sig: _FileSig) -> None:
        if kind == "workdir":
            self._workdir_sig = sig
        else:
            self._session_sigs[scope_key] = sig

    def _persist_add(self, grant: Grant) -> None:
        target = self._workdir_file() if grant.kind == "workdir" else self._session_file(grant.scope_key)
        if target is None:
            return
        merged, sig = self._update_persisted_file(
            target,
            lambda current: [*(g for g in current if g.id != grant.id), grant],
        )
        self._sync_memory_for_kind(grant.kind, grant.scope_key, merged)
        self._record_sig(grant.kind, grant.scope_key, sig)

    def _persist_remove(self, grant: Grant) -> None:
        target = self._workdir_file() if grant.kind == "workdir" else self._session_file(grant.scope_key)
        if target is None:
            return
        merged, sig = self._update_persisted_file(
            target,
            lambda current: [g for g in current if g.id != grant.id],
        )
        self._sync_memory_for_kind(grant.kind, grant.scope_key, merged)
        self._record_sig(grant.kind, grant.scope_key, sig)

    # ---------------------------------------------------------------- queries

    def add(
        self,
        scope_key: str,
        kind: GrantKind,
        path: str,
        workdir_root: str = "",
        source: str = "user",
        access: GrantAccess = "read",
        *,
        owner: str = "",
    ) -> Grant:
        grant = Grant(
            id=uuid.uuid4().hex[:12],
            kind=kind,
            path=confine.real(path),
            scope_key=scope_key,
            workdir_root=confine.real(workdir_root) if workdir_root else "",
            created_at=time.time(),
            source=source,
            access=access,
        )
        with self._lock:
            if self._dir is not None and kind in _PERSISTED:
                self._persist_add(grant)
            else:
                self._ensure_loaded(scope_key)
                self._grants[grant.id] = grant
                if owner and kind in _TEMPORARY:
                    self._turn_owners[grant.id] = {owner}
        return grant

    def register_owner(self, scope_key: str, owner: str) -> None:
        """Mark *owner* active for *scope_key* so abandoned threads cannot re-claim grants after end_turn."""
        if not owner:
            return
        with self._lock:
            self._active_owners.setdefault(scope_key, set()).add(owner)

    def deregister_owner(self, scope_key: str, owner: str) -> None:
        """Mark *owner* inactive for *scope_key* without revoking grants shared with live siblings."""
        if not owner:
            return
        with self._lock:
            active = self._active_owners.get(scope_key)
            if active is not None:
                active.discard(owner)

    def _owner_is_active(self, scope_key: str, owner: str) -> bool:
        active = self._active_owners.get(scope_key)
        return active is None or owner in active

    def has_turn_grants(self, scope_key: str) -> bool:
        """Return whether *scope_key* currently has any owner-tracked ``turn`` grant."""
        with self._lock:
            if not self._turn_owners:
                return False
            return any(
                (grant := self._grants.get(grant_id)) is not None
                and grant.scope_key == scope_key
                and grant.kind == "turn"
                for grant_id in self._turn_owners
            )

    def claim_turn_grants(self, scope_key: str, path: str, *, owner: str, access: GrantAccess = "read") -> None:
        """Record *owner* as a live user of any active ``turn`` grant in *scope_key* covering *path*."""
        if not owner:
            return
        with self._lock:
            if not self._turn_owners or not self._owner_is_active(scope_key, owner):
                return
        resolved = confine.real(path)
        with self._lock:
            if not self._owner_is_active(scope_key, owner):
                return
            for grant_id, owners in self._turn_owners.items():
                grant = self._grants.get(grant_id)
                if (
                    grant is None
                    or grant.scope_key != scope_key
                    or grant.kind != "turn"
                    or (access == "write" and grant.access != "write")
                ):
                    continue
                if confine.is_within(resolved, grant.path):
                    owners.add(owner)

    def paths(self, scope_key: str, workdir_root: str = "", access: GrantAccess | None = None) -> list[str]:
        """Directory/file grants (``turn``, ``session``, ``workdir``) of a scope, optionally of one access."""
        reads, writes = self.paths_by_access(scope_key, workdir_root)
        if access is None:
            return sorted(set(reads).union(writes))
        return writes if access == "write" else reads

    def paths_by_access(self, scope_key: str, workdir_root: str) -> tuple[list[str], list[str]]:
        """Partition one refresh so a concurrent revocation cannot split the snapshot."""
        workdir = confine.real(workdir_root) if workdir_root else ""
        reads: set[str] = set()
        writes: set[str] = set()
        with self._lock:
            self._ensure_loaded(scope_key)
            for grant in self._grants.values():
                if grant.kind != "once" and self._matches(grant, scope_key, workdir):
                    (writes if grant.access == "write" else reads).add(grant.path)
        return sorted(reads), sorted(writes)

    def unload_session(self, scope_key: str) -> None:
        """Only evict grants that can be reloaded from the session file."""
        with self._lock:
            if self._session_file(scope_key) is not None:
                self._session_sigs.pop(scope_key, None)
                self._sync_memory_for_kind("session", scope_key, [])

    def take_once(self, scope_key: str, path: str) -> Grant | None:
        """Consume a ``once`` grant for exactly *path*, if one is pending."""
        resolved = confine.real(path)
        with self._lock:
            for grant in list(self._grants.values()):
                if grant.kind == "once" and grant.scope_key == scope_key and grant.path == resolved:
                    del self._grants[grant.id]
                    self._turn_owners.pop(grant.id, None)
                    return grant
        return None

    def end_turn(self, scope_key: str, *, owner: str | None = None) -> list[Grant]:
        with self._lock:
            if owner is None:
                self._active_owners.pop(scope_key, None)
                ended = [g for g in self._grants.values() if g.scope_key == scope_key and g.kind in _TEMPORARY]
                for grant in ended:
                    del self._grants[grant.id]
                    self._turn_owners.pop(grant.id, None)
                return ended
            active = self._active_owners.get(scope_key)
            if active is not None:
                active.discard(owner)
            ended = []
            for grant in list(self._grants.values()):
                if grant.scope_key != scope_key or grant.kind not in _TEMPORARY:
                    continue
                owners = self._turn_owners.get(grant.id)
                if owners is None or owner not in owners:
                    continue
                owners.discard(owner)
                if not owners:
                    ended.append(grant)
                    del self._grants[grant.id]
                    self._turn_owners.pop(grant.id, None)
            return ended

    def revoke(self, grant_id: str) -> Grant | None:
        with self._lock:
            grant = self._grants.get(grant_id)
            if grant is None:
                return None
            if self._dir is not None and grant.kind in _PERSISTED:
                self._persist_remove(grant)
            else:
                del self._grants[grant_id]
                self._turn_owners.pop(grant_id, None)
            return grant

    @staticmethod
    def _matches(grant: Grant, scope_key: str, workdir: str) -> bool:
        if grant.kind == "workdir":
            # Working directory grants are read-only, even if the file says otherwise.
            return bool(workdir) and grant.access == "read" and confine.same_directory(grant.workdir_root, workdir)
        return grant.scope_key == scope_key

    def entries(self, scope_key: str | None = None, workdir_root: str = "") -> list[Grant]:
        """List applicable grants, or all loaded grants when no scope is given."""
        workdir = confine.real(workdir_root) if workdir_root else ""
        with self._lock:
            if scope_key is not None:
                self._ensure_loaded(scope_key)
            else:
                self._sync_workdirs()
                for key in tuple(self._session_sigs):
                    self._sync_session(key)
            return sorted(
                (g for g in self._grants.values() if scope_key is None or self._matches(g, scope_key, workdir)),
                key=lambda g: g.created_at,
            )

    def _persisted_files(self) -> Generator[Path]:
        if self._dir is not None:
            yield from sorted((self._dir / "sessions").glob("*.json"))
            yield self._dir / "workdirs.json"

    def persisted_session_ids(self) -> Generator[str]:
        """UUID spellings are preserved in session filenames, even after the chat was removed."""
        if self._dir is not None:
            for path in (self._dir / "sessions").glob("*.json"):
                yield path.stem

    def list_persisted(self) -> list[Grant]:
        """Every durable grant on disk, for the CLI (no session needs to be live)."""
        return [grant for path in self._persisted_files() for grant in self._read_available(path) or ()]

    def revoke_persisted(self, grant_id: str) -> Grant | None:
        """Find the grant across independent files, then lock and recheck its owner."""
        unreadable: list[Path] = []
        for path in self._persisted_files():
            entries = self._read_available(path)
            if entries is None:
                unreadable.append(path)
                continue
            if not any(entry.id == grant_id for entry in entries):
                continue
            with self._file_lock(path):
                current = self._read(path)
                removed = next((entry for entry in current if entry.id == grant_id), None)
                if removed is None:
                    continue
                self._write(path, [entry for entry in current if entry.id != grant_id])
            with self._lock:
                self._grants.pop(grant_id, None)
            return removed
        if unreadable:
            raise ValueError(f"Cannot locate grant {grant_id} with unreadable files: {', '.join(map(str, unreadable))}")
        return None
