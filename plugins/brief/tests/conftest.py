# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Make the plugin importable as ``plugins.brief`` however pytest was started.

This directory is no package: pytest puts it, not the repository root, on
``sys.path``, so ``uv run pytest plugins/brief/tests`` could not import the
plugin without this.
"""

from __future__ import annotations

import sys
from pathlib import Path

_REPO_ROOT = str(Path(__file__).resolve().parents[3])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
