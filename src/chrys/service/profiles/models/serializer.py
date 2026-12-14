# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Model profile serializer — convert ModelProfile dataclasses to YAML-ready dicts."""

from __future__ import annotations

import hashlib
import logging
from dataclasses import MISSING, fields
from pathlib import Path
from typing import TYPE_CHECKING, Any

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


def _user_profiles_dir() -> Path:
    """Return the user model profiles directory."""
    from chrys.foundation.platform import get_platform

    return get_platform().config_dir / "models"


def _require_filename_safe_id(profile_id: str) -> None:
    """Refuse ids that would resolve ``<id>.yaml`` outside the models directory."""
    if not is_filename_safe_profile_name(profile_id):
        msg = f"Model profile id {profile_id!r} is not filename-safe; use a bare id, not a path"
        raise ValueError(msg)


def profile_filename_stem(profile_id: str) -> str:
    """Return a UTF-8 filesystem-safe stem for *profile_id*.

    Normal UTF-8 IDs keep ``<id>.yaml``; IDs with surrogates hash to a stable
    ASCII stem so platforms such as macOS APFS do not reject them.
    """
    try:
        profile_id.encode("utf-8")
    except UnicodeEncodeError:
        digest = hashlib.sha256(profile_id.encode("utf-8", errors="surrogatepass")).hexdigest()
        return f"profile-{digest[:16]}"
    return profile_id


def stored_profile_id(path: Path) -> str | None:
    """Read the owner ID of *path*, or None if the file does not exist."""
    from chrys.service.profiles.models.loader import ModelProfileLoadError, load_profile_from_yaml

    try:
        path.lstat()
    except FileNotFoundError:
        return None
    except OSError as err:
        raise ModelProfileLoadError(f"Cannot inspect model profile file {path}: {err}") from err
    return load_profile_from_yaml(path).id


def save_profile(profile: ModelProfile, *, path: Path | None = None) -> Path:
    """Serialize *profile* to YAML and write to ``~/.chrys/models/{stem}.yaml``.

    When *path* is given, it must live inside the user models directory and is
    updated in place. Returns the path written.

    Raises:
        ValueError: If ``profile.id`` is not filename-safe or *path* escapes the directory.
    """
    from chrys.service.profiles.models.loader import ModelProfileLoadError

    _require_filename_safe_id(profile.id)
    target_dir = _user_profiles_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    if path is not None:
        if path.parent != target_dir:
            msg = f"Model profile path {path} must live inside {target_dir}"
            raise ValueError(msg)
        target_path = path
    else:
        target_path = target_dir / f"{profile_filename_stem(profile.id)}.yaml"
    try:
        owner_id = stored_profile_id(target_path)
    except ModelProfileLoadError as err:
        msg = f"Cannot verify ownership of model profile file {target_path.name}; refusing to overwrite it."
        raise ValueError(msg) from err
    if owner_id is not None and owner_id != profile.id:
        msg = f"Model profile file {target_path.name} belongs to another profile; refusing to overwrite it."
        raise ValueError(msg)
    data = profile_to_dict(profile)
    text = dump_yaml(data)
    target_path.write_text(text, encoding="utf-8")
    logger.debug("Saved model profile to %s", target_path)
    return target_path


def delete_profile(profile_id: str, *, path: Path | None = None) -> bool:
    """Delete the model profile YAML file for *profile_id*.

    When *path* is given, that exact file is removed — the on-disk filename may
    differ from the id (the loader accepts ``.yml`` files and an ``id`` field
    that does not match the filename stem).  The target must live in the user
    profiles directory; anything elsewhere is refused.  When *path* is omitted,
    the canonical ``<stem>.yaml`` name is used.

    Returns True if the file existed and was removed, False otherwise.

    Raises:
        ValueError: If ``profile_id`` is not filename-safe.
    """
    from chrys.service.profiles.models.loader import ModelProfileLoadError

    _require_filename_safe_id(profile_id)
    directory = _user_profiles_dir()
    if path is None:
        path = directory / f"{profile_filename_stem(profile_id)}.yaml"
    elif path.parent != directory:
        return False
    try:
        owner_id = stored_profile_id(path)
    except ModelProfileLoadError:
        return False
    if owner_id != profile_id:
        return False
    if path.is_file():
        path.unlink()
        logger.debug("Deleted model profile %s", path)
        return True
    return False
