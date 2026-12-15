# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Directory entry identity for mutation attribution and rollback."""

from __future__ import annotations

import os
import stat
import unicodedata

from chrys.foundation.platform.files import directory_ignores_case, directory_normalizes_unicode


def spelling_key(path: str) -> str:
    """Find potential aliases. Equality alone does not prove file identity."""
    return unicodedata.normalize("NFD", path.casefold())


def same_directory_entry(left: str, right: str) -> bool:
    """Verify a spelling collision without following the final symlink or merging hard links."""
    parent, name = os.path.split(left)
    other_parent, other_name = os.path.split(right)

    if spelling_key(name) != spelling_key(other_name):
        return False

    def ascii_case_pair() -> bool:
        return (
            name.isascii()
            and other_name.isascii()
            and name.lower() == other_name.lower()
            and directory_ignores_case(parent)
        )

    try:
        if parent != other_parent:
            directory = os.stat(parent)
            if not stat.S_ISDIR(directory.st_mode) or not os.path.samestat(directory, os.stat(other_parent)):
                return False
        if name == other_name:
            return True
        try:
            entry = os.lstat(left)
        except FileNotFoundError:
            # With no inode, require volume support for each difference.
            # Full case folding alone can conflate distinct names (ß and ss).
            a, b = name, other_name
            if a.lower() != b.lower():
                if not directory_normalizes_unicode(parent):
                    return False
                a, b = unicodedata.normalize("NFD", a), unicodedata.normalize("NFD", b)
            if a != b and not (a.lower() == b.lower() and len(a) == len(b) and directory_ignores_case(parent)):
                return False
            try:
                os.lstat(right)
            except FileNotFoundError:
                return True
            return False
        if not os.path.samestat(entry, os.lstat(right)):
            return False
        if entry.st_nlink == 1 or ascii_case_pair():
            return True
        # A second link elsewhere does not make two spellings of this
        # name distinct. Count matching names only when the inode is shared.
        key = spelling_key(name)
        with os.scandir(parent) as siblings:
            return sum(1 for item in siblings if spelling_key(item.name) == key and item.inode() == entry.st_ino) == 1
    except OSError, ValueError:
        return False
