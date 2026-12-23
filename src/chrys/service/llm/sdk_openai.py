# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The ``AsyncOpenAI`` client Chrys builds for every OpenAI-SDK provider.

Importing this module loads the OpenAI SDK; the client factory imports it only
while it builds such a client.
"""

from __future__ import annotations

from openai import AsyncOpenAI, omit
from openai._models import FinalRequestOptions

from chrys.service.llm.sdk_headers import CaseFoldedDefaultHeaders
from chrys.service.llm.sdk_retry import DeterministicConnectionSleepGuard


class RetryGuardedAsyncOpenAI(DeterministicConnectionSleepGuard, CaseFoldedDefaultHeaders, AsyncOpenAI):
    """``AsyncOpenAI`` that does not retry a connection error that cannot self-heal, and sends each header name once."""

    async def _prepare_options(self, options: FinalRequestOptions) -> FinalRequestOptions:
        options = await super()._prepare_options(options)
        # After the SDK resolves the key provider, an unauthenticated endpoint
        # needs an explicit omission on the request. The SDK strips omissions
        # from default_headers before checking credentials.
        if self.api_key or not options.security.get("bearer_auth"):
            return options
        headers = options.headers or {}
        if not any(name.lower() == "authorization" for name in (*self._custom_headers, *headers)):
            options.headers = {**headers, "Authorization": omit}
        return options
