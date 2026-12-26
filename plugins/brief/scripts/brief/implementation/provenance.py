"""Shared JSON serialization and content hashing; no startup source audit."""

from __future__ import annotations

import hashlib
import json


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def dump(value):
    return json.dumps(value, ensure_ascii=False, default=lambda x: x.to_dict() if hasattr(x, "to_dict") else str(x))
