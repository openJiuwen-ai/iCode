#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

sys.dont_write_bytecode = True

_ROOT = str(Path(__file__).resolve().parents[2])
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

CI_PROTOCOL = 11

from engineering.testing import evidence as _evidence  # noqa: E402
from engineering.testing.evidence import *  # noqa: E402, F401, F403
from engineering.testing.evidence import (  # noqa: E402, F401
    __all__,
    _PLAYWRIGHT_PATTERN,
    _balance_groups,
    _is_concurrent_safe,
    _parse_workers,
    _resolve_pg_urls,
    _uses_browser,
    main,
)


class _FacadeModule(types.ModuleType):

    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        for sub in (_evidence, *_evidence._SUBMODULES):
            if name in sub.__dict__:
                setattr(sub, name, value)

    def __delattr__(self, name):
        super().__delattr__(name)
        for sub in (_evidence, *_evidence._SUBMODULES):
            if name in sub.__dict__:
                delattr(sub, name)


_module = sys.modules.get(__name__)
if _module is not None and _module.__dict__ is globals():
    _module.__class__ = _FacadeModule


if __name__ == '__main__':
    main()
