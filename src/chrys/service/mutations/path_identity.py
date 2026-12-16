# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Directory entry identity for mutation attribution and rollback."""

from __future__ import annotations

import os
import stat
import unicodedata

from chrys.foundation.platform.files import directory_ignores_case, directory_normalizes_unicode


def is_physical_route(path: str) -> bool:
    """Check a previously resolved path, allowing deleted directories to be recreated."""
    try:
        resolved = os.path.realpath(path, strict=os.path.ALLOW_MISSING)
    except OSError, ValueError:
        return False
    return os.path.normcase(resolved) == os.path.normcase(path)


def is_restorable_leaf(path: str) -> bool:
    """A file restore can replace a final link, never a real directory."""
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        return True
    except OSError, ValueError:
        return False
    return stat.S_ISREG(mode) or stat.S_ISLNK(mode)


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


def _same_missing_entry(left: str, right: str) -> bool:
    """Compare the entire missing suffix, including deleted directories."""
    parent = _existing_ancestor(os.path.dirname(left))
    other_parent = _existing_ancestor(os.path.dirname(right))
    if not os.path.samefile(parent, other_parent):
        return False
    a = left[len(parent) :].lstrip(os.sep)
    b = right[len(other_parent) :].lstrip(os.sep)
    normalizes = not (a.isascii() and b.isascii()) and directory_normalizes_unicode(parent)
    if normalizes:
        a, b = unicodedata.normalize("NFD", a), unicodedata.normalize("NFD", b)
    if a == b:
        return True
    if len(a) != len(b) or not directory_ignores_case(parent):
        return False

    def simple_fold(char: str) -> str:
        folded = char.casefold()
        # On Mac volumes, ẞ and ß share a one-character lowercase form
        # even though both fold to "ss". Never compare expanded strings.
        if len(folded) != 1 and normalizes:
            folded = char.lower()
        return folded if len(folded) == 1 else char

    return all(x == y or simple_fold(x) == simple_fold(y) for x, y in zip(a, b, strict=True))


def same_directory_entry(left: str, right: str) -> bool:
    """Verify a spelling collision without following the final symlink or merging hard links."""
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
                return _same_missing_entry(left, right)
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
