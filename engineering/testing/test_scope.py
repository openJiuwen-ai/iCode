#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import fnmatch
import json
import os
import re
import shlex
import subprocess
import sys
import types
from pathlib import Path

sys.dont_write_bytecode = True

_ROOT = str(Path(__file__).resolve().parents[2])
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from engineering.testing import scope as _scope  # noqa: E402
from engineering.testing.scope import *  # noqa: E402, F401, F403
from engineering.testing.scope import __all__, _matches, _path_matcher, main  # noqa: E402, F401


class _FacadeModule(types.ModuleType):

    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        for sub in (_scope, *_scope._SUBMODULES):
            if name in sub.__dict__:
                setattr(sub, name, value)

    def __delattr__(self, name):
        super().__delattr__(name)
        for sub in (_scope, *_scope._SUBMODULES):
            if name in sub.__dict__:
                delattr(sub, name)


_module = sys.modules.get(__name__)
if _module is not None and _module.__dict__ is globals():
    _module.__class__ = _FacadeModule


if __name__ == '__main__':
    main()
