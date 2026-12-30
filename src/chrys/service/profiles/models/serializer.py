# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Model profile serializer — convert ModelProfile dataclasses to YAML-ready dicts."""

from __future__ import annotations

import logging
from dataclasses import MISSING, fields
from pathlib import Path
from typing import TYPE_CHECKING, Any

from chrys.foundation.platform.files import atomic_write_text
from chrys.foundation.text.yaml_io import dump_yaml
from chrys.service.profiles.file_scan import is_filename_safe_profile_name

if TYPE_CHECKING:
    from chrys.service.profiles.models.schema import ModelProfile

logger = logging.getLogger(__name__)


def profile_to_dict(profile: ModelProfile) -> dict[str, Any]:
    """Serialize a ModelProfile to a dict suitable for ``yaml.dump()``.

    Fields at their default value are omitted (except ``id`` and ``name``
    which are always emitted).
    """
    result: dict[str, Any] = {}
    always_emit = {"id", "name"}
    for f in fields(profile):
        val = getattr(profile, f.name)
        if f.name not in always_emit:
            if f.default is not MISSING and val == f.default:
                continue
            if f.default_factory is not MISSING:
                try:
                    if val == f.default_factory():
                        continue
                except TypeError:
                    pass
        result[f.name] = val
    return result


def user_profiles_dir() -> Path:
    """Return the user model profiles directory."""
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir / "models"


def _require_filename_safe_id(profile_id: str) -> None:
    """Refuse ids that would resolve ``<id>.yaml`` outside the models directory."""
    if not is_filename_safe_profile_name(profile_id):
        msg = f"Model profile id {profile_id!r} is not filename-safe; use a bare id, not a path"
        raise ValueError(msg)


def profile_path(profile_id: str) -> Path:
    """Resolve a safe canonical file for user edits."""
    _require_filename_safe_id(profile_id)
    return user_profiles_dir() / f"{profile_id}.yaml"


def save_profile(profile: ModelProfile) -> Path:
    """Serialize *profile* to YAML and write to ``~/.chrys/models/{id}.yaml``.

    Returns the path written.

    Raises:
        ValueError: If ``profile.id`` is not filename-safe.
    """
    path = profile_path(profile.id)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = profile_to_dict(profile)
    text = dump_yaml(data)
    atomic_write_text(path, text)
    logger.debug("Saved model profile to %s", path)
    return path


def delete_profile(profile_id: str, *, path: Path | None = None) -> bool:
    """Delete the model profile YAML file for *profile_id*.

    When *path* is given, that exact file is removed — the on-disk filename may
    differ from the id (the loader accepts ``.yml`` files and an ``id`` field
    that does not match the filename stem).  The target must live in the user
    profiles directory; anything elsewhere is refused.  When *path* is omitted,
    the canonical ``<id>.yaml`` name is used.

    Returns True if the file existed and was removed, False otherwise.

    Raises:
        ValueError: If ``profile_id`` is not filename-safe.
    """
    _require_filename_safe_id(profile_id)
    directory = user_profiles_dir()
    if path is None:
        path = directory / f"{profile_id}.yaml"
    elif path.parent != directory:
        return False
    if path.is_file():
        path.unlink()
        logger.debug("Deleted model profile %s", path)
        return True
    return False
