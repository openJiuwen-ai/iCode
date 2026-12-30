// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { requestJson } from '../../../foundation/auth-management/src/shared/request.js'

caseTest('requestJson keeps the network cause behind fetch failed in the thrown message', { category: 'unit', reason: 'Node fetch failures only say "fetch failed"; the credential-bearing helper must surface the cause (code/name) so downstream plugins can classify certificate, timeout and connectivity failures instead of showing a bare TypeError.' }, async () => {
  const closed = createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const closedPort = (closed.address() as AddressInfo).port
  closed.close(); await once(closed, 'close')
  await assert.rejects(requestJson(`http://127.0.0.1:${closedPort}/token`, { timeoutMs: 500 }), error =>
    error instanceof Error && /^auth endpoint unreachable: /.test(error.message) && /\(ECONNREFUSED\)$/.test(error.message),
  'connection refused must keep the fixed prefix and the cause code')

  const hanging = createServer(() => { })
  hanging.listen(0, '127.0.0.1')
  await once(hanging, 'listening')
  try {
    const port = (hanging.address() as AddressInfo).port
    await assert.rejects(requestJson(`http://127.0.0.1:${port}/token`, { timeoutMs: 150 }), error =>
      error instanceof Error && /^auth endpoint unreachable: /.test(error.message) && /\(TimeoutError\)$/.test(error.message),
    'abort timeouts must surface the TimeoutError name as the cause code')
  } finally { hanging.close(); await once(hanging, 'close') }
})
