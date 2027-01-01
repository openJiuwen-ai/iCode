# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Directory entry identity for mutation attribution and rollback."""

from __future__ import annotations

import os
import stat
import unicodedata
from collections.abc import Iterable, Iterator

from chrys.foundation.platform.files import directory_ignores_case, directory_normalizes_unicode

# File IDs are nonnegative. A missing directory is distinct from an
# unobservable directory and from legacy records without evidence.
MISSING_PARENT = (-1, -1)
type ParentChain = tuple[tuple[int, int], ...]


def parent_identity(path: str) -> tuple[int, int] | None:
    """Distinguish a missing parent from one we cannot identify."""
    try:
        entry = os.stat(os.path.dirname(path))
    except FileNotFoundError:
        return None
    except OSError, ValueError:
        return (0, 0)
    return (entry.st_dev, entry.st_ino) if stat.S_ISDIR(entry.st_mode) else (0, 0)


def parent_chain(path: str) -> ParentChain:
    """Record physical directory identities from the immediate parent to the root."""
    return tuple(_parents(path))


def _parents(path: str) -> Iterator[tuple[int, int]]:
    while (parent := os.path.dirname(path)) != path:
        yield parent_identity(path) or MISSING_PARENT
        path = parent


def directory_states(paths: Iterable[str]) -> dict[str, ParentChain]:
    """Observe directory operands and any missing ancestors without following redirects."""
    states: dict[str, ParentChain] = {}
    for path in paths:
        while path and path not in states:
            child = os.path.join(path, "")
            if not restore_parent_unchanged(child):
                break
            chain = parent_chain(child)
            if not chain or chain[0][1] == 0 or (chain[0] == MISSING_PARENT and os.path.lexists(path)):
                break
            states[path] = chain
            parent = os.path.dirname(path)
            if parent == path or os.path.lexists(parent):
                break
            path = parent
    return states


def with_recreated(path: str, chain: ParentChain, created: dict[str, tuple[int, int]]) -> ParentChain:
    if not created:
        return chain
    result = []
    for identity in chain:
        path = os.path.dirname(path)
        result.append(created.get(path, identity))
    return tuple(result)


def recreate_parents(parent: str, created: dict[str, tuple[int, int]]) -> None:
    """Claim only directories created by this restore, including intermediate ones."""
    missing = []
    current = parent
    while not os.path.lexists(current):
        missing.append(current)
        ancestor = os.path.dirname(current)
        if ancestor == current:
            raise FileNotFoundError(parent)
        current = ancestor
    for directory in reversed(missing):
        os.mkdir(directory, 0o700)
        entry = os.lstat(directory)
        if not entry.st_ino or not stat.S_ISDIR(entry.st_mode):
            raise OSError("Cannot identify restored directory")
        created[directory] = (entry.st_dev, entry.st_ino)


def parent_continues(previous: ParentChain, current: Iterable[tuple[int, int]]) -> bool:
    """The nearest surviving directory must be the one observed at the same depth."""
    for expected, actual in zip(previous, current, strict=False):
        if actual != MISSING_PARENT:
            return actual[1] > 0 and actual == expected
        if expected[1] == 0:
            return False
    return False


def restore_parent_unchanged(path: str, expected: ParentChain | None = None) -> bool:
    """Missing directories may be recreated, existing ones must still belong to this path."""
    parent = os.path.dirname(path)
    try:
        physical = os.path.realpath(parent, strict=os.path.ALLOW_MISSING)
        if os.path.normcase(physical) != os.path.normcase(parent):
            return False
        if expected is None:
            return True
        return parent_continues(expected, _parents(path))
    except OSError, ValueError:
        return False


def restore_path_available(path: str, *, writable: bool = False) -> bool:
    """Inspect the entry itself, including dangling links, before committing a group."""
    if not restore_parent_unchanged(path):
        return False
    parent = os.path.dirname(path)
    try:
        try:
            mode = os.lstat(path).st_mode
        except FileNotFoundError:
            return not writable or os.access(_existing_ancestor(parent), os.W_OK)
        if stat.S_ISLNK(mode):
            return not writable or os.access(parent, os.W_OK)
        return stat.S_ISREG(mode) and (not writable or os.access(path, os.W_OK))
    except OSError, ValueError:
        return False


def spelling_key(path: str) -> str:
    """Find potential aliases. Equality alone does not prove file identity."""
    return unicodedata.normalize("NFD", path.casefold())


def _existing_ancestor(path: str) -> str:
    while True:
        try:
            os.stat(path)
            return path
        except FileNotFoundError:
            parent = os.path.dirname(path)
            if parent == path:
                raise
            path = parent


def normalized_spelling(root: str) -> str:
    """Use NFC only when lookup confirms that it denotes the same path."""
    normalized = unicodedata.normalize("NFC", root)
    if normalized == root:
        return root
    try:
        return normalized if os.path.samefile(root, normalized) else root
    except FileNotFoundError:
        # An untracked directory can disappear after its last file is
        # deleted. Its surviving ancestor identifies the volume.
        if os.path.exists(root) or os.path.exists(normalized):
            return root
        try:
            ancestor = _existing_ancestor(root)
        except OSError:
            return root
        if directory_normalizes_unicode(ancestor):
            return normalized
    except OSError, ValueError:
        pass
    return root


def _same_missing_entry(left: str, right: str, *, protect_missing: bool) -> bool:
    """Compare the entire missing suffix, including deleted directories."""
    parent = _existing_ancestor(os.path.dirname(left))
    other_parent = _existing_ancestor(os.path.dirname(right))
    if not os.path.samefile(parent, other_parent):
        return False
    a = left[len(parent) :].lstrip(os.sep)
    b = right[len(other_parent) :].lstrip(os.sep)
    return same_missing_name(parent, a, b, protect_missing=protect_missing)


def same_missing_name(parent: str, a: str, b: str, *, protect_missing: bool = False) -> bool:
    """Compare absent names using their existing ancestor's filesystem rules."""
    normalizes = not (a.isascii() and b.isascii()) and directory_normalizes_unicode(parent)
    if normalizes:
        a, b = unicodedata.normalize("NFD", a), unicodedata.normalize("NFD", b)
    if a == b:
        return True
    if not directory_ignores_case(parent):
        return False
    # APFS can fold one character into several (ß / ss). NTFS can
    # distinguish these names as well as composed and decomposed forms.
    if protect_missing and normalizes and spelling_key(a) == spelling_key(b):
        return True
    if len(a) != len(b):
        return False

    def simple_fold(char: str) -> str:
        folded = char.casefold()
        # On Mac volumes, ẞ and ß share a one-character lowercase form
        # even though both fold to "ss". Never compare expanded strings.
        if len(folded) != 1 and normalizes:
            folded = char.lower()
        return folded if len(folded) == 1 else char

    return all(x == y or simple_fold(x) == simple_fold(y) for x, y in zip(a, b, strict=True))


def same_directory_entry(left: str, right: str, *, protect_missing: bool = False) -> bool:
    """Verify a spelling collision without following the final symlink or merging hard links.

    Use protect_missing only to withhold a restore, never to select its source.
    """
    parent, name = os.path.split(left)
    other_parent, other_name = os.path.split(right)
    if spelling_key(name) != spelling_key(other_name):
        return False

    try:
        try:
            entry = os.lstat(left)
        except FileNotFoundError:
            try:
                os.lstat(right)
            except FileNotFoundError:
                return _same_missing_entry(left, right, protect_missing=protect_missing)
            return False
        if parent != other_parent and not os.path.samefile(parent, other_parent):
            return False
        if name == other_name:
            return True
        if not os.path.samestat(entry, os.lstat(right)):
            return False
        if entry.st_nlink == 1 or (name.isascii() and other_name.isascii() and directory_ignores_case(parent)):
            return True
        # A second link elsewhere does not make two spellings of this
        # name distinct. Count matching names only when the inode is shared.
        key = spelling_key(name)
        with os.scandir(parent) as siblings:
            return sum(1 for item in siblings if spelling_key(item.name) == key and item.inode() == entry.st_ino) == 1
    except OSError, ValueError:
        return False
