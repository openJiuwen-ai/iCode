# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""iCode ``computer`` Python extension entrypoint (lazy-loaded so ``icode-cua-setup`` runs without ``chrys``)."""

from __future__ import annotations

from typing import Any

__all__ = ["extension"]


def __getattr__(name: str) -> Any:
    if name == "extension":
        from .adapter import extension

        return extension
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
