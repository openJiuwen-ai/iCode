# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real file confinement refuses a second sandbox before any service I/O."""

from __future__ import annotations

import pytest

from .conftest import Sandbox, needs_kernel

pytestmark = needs_kernel


@pytest.mark.parametrize("url", ["", "http://sandbox.invalid"])
def test_real_guard_refuses_shell_sandbox_composition(sandbox: Sandbox, url: str) -> None:
    result = sandbox.run(
        f"URL = {url!r}\n"
        """
import asyncio
from chrys.foundation import guard
from chrys.foundation.config.settings import Settings
from chrys.service.sandbox import backend, client as box_client, supervisor
from contextlib import asynccontextmanager
calls = []
@asynccontextmanager
async def no_server(network_mode='guarded'):
    calls.append('server')
    raise AssertionError('unsupported composition started a server')
    yield

def no_client(base_url, token, timeout, *, trust_env):
    calls.append('client')
    raise AssertionError('unsupported composition connected to a server')
supervisor.leased_server = no_server
box_client.connect = no_client
async def run():
    assert guard.confined()
    try:
        await backend.run_shell(Settings(sandbox_enabled=True, sandbox_url=URL, sandbox_token='secret-sentinel'),
            argv=['touch', os.path.join(WS, 'must-not-run')], cwd=WS, timeout_seconds=5,
            linux=sys.platform.startswith('linux'))
    except backend.SandboxError as exc:
        text = str(exc)
        expected = 'cannot be combined' if sys.platform.startswith('linux') else 'supported only on Linux'
        assert expected in text
        assert 'secret-sentinel' not in text
        assert not calls
        assert not os.path.exists(os.path.join(WS, 'must-not-run'))
        return 'refused-before-io'
    raise AssertionError('unsupported composition ran')
check('composition', lambda: asyncio.run(run()))
"""
    )
    assert result["__status__"]["value"] == "active"
    assert result["composition"] == {"ok": True, "value": "refused-before-io"}
