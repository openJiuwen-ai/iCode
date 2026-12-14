# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""A redaction key is complete and identical for every concurrent reader."""

from pathlib import Path
from types import SimpleNamespace

import pytest

from chrys.foundation.sandbox.process import client
from tests.support.secure_files import plant_owner_only_bytes


def runtime(config: Path) -> client.Runtime:
    return client.Runtime(config_dir=config, settings=client.SandboxSettings(audit_redact_paths=True))


def test_first_key_publication_never_exposes_empty_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    first, second = runtime(tmp_path), runtime(tmp_path)
    interleaved: list[bytes] = []
    generating = False

    def generate(n: int) -> bytes:
        nonlocal generating
        if not generating:
            generating = True
            # A second process reaches the key after the first has started generating it.
            interleaved.append(second._audit_key())
            return b"A" * n
        return b"B" * n

    monkeypatch.setattr(client, "secrets", SimpleNamespace(token_bytes=generate))
    key = first._audit_key()
    assert interleaved == [key] and len(key) == 32
    assert second._audit_key() == runtime(tmp_path)._audit_key() == key
    assert list((tmp_path / "sandbox").iterdir()) == [tmp_path / "sandbox" / "audit.key"]


@pytest.mark.parametrize("length", [0, 1, 31, 33])
def test_invalid_existing_key_is_not_cached(tmp_path: Path, length: int) -> None:
    target = tmp_path / "sandbox" / "audit.key"
    target.parent.mkdir()
    plant_owner_only_bytes(target, b"x" * length)
    rt = runtime(tmp_path)
    with pytest.raises(OSError, match=r"audit.*key|key.*audit"):
        rt._audit_key()
    assert rt._redact_key is None


def test_existing_complete_key_is_reused(tmp_path: Path) -> None:
    target = tmp_path / "sandbox" / "audit.key"
    target.parent.mkdir()
    plant_owner_only_bytes(target, b"x" * 32)
    assert runtime(tmp_path)._audit_key() == b"x" * 32
    assert runtime(tmp_path).logged_path("/example") == runtime(tmp_path).logged_path("/example")


def test_failed_publication_cleans_temporary_and_can_recover(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    rt = runtime(tmp_path)

    def refuse(source: Path, target: Path) -> None:
        raise OSError("publication refused")

    with monkeypatch.context() as patch:
        patch.setattr(client, "publish_file_no_replace", refuse)
        with pytest.raises(OSError, match="publication refused"):
            rt._audit_key()
    assert rt._redact_key is None
    assert list((tmp_path / "sandbox").iterdir()) == []
    assert len(rt._audit_key()) == 32


def test_concurrent_instances_share_one_complete_key(tmp_path: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=4) as pool:
        keys = list(pool.map(lambda _: runtime(tmp_path)._audit_key(), range(8)))
    assert len(keys[0]) == 32 and all(key == keys[0] for key in keys)
    assert runtime(tmp_path)._audit_key() == keys[0]
