// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type Server } from 'node:net'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { clientTestPorts } from '../../../support/client/client-test-ports.js'

caseTest('client upgrade ports remain reserved together until three distinct endpoints have been selected', {
  category: 'harness', reason: 'Uses native loopback listeners to protect the upgrade fixture from reselecting a port it just released; no client installation or external service is required.',
}, async () => {
  const reservations: Server[] = []
  const ports = await clientTestPorts(() => {
    assert.ok(reservations.every(server => server.listening), 'earlier selections must still be held when choosing the next endpoint')
    const server = createServer()
    reservations.push(server)
    return server
  })
  assert.equal(new Set(Object.values(ports)).size, 3)
  assert.ok(reservations.every(server => !server.listening && server.address() === null), 'selection releases every owned reservation')
})

caseTest('client upgrade port selection releases earlier reservations when a later bind fails', {
  category: 'harness', reason: 'Injects a native listener bind error and verifies error identity and ownership cleanup without retrying allocation.',
}, async t => {
  const reservations: Server[] = [], failure = new Error('injected reservation bind failure')
  await assert.rejects(clientTestPorts(() => {
    const server = createServer()
    reservations.push(server)
    if (reservations.length === 2) t.mock.method(server, 'listen', () => {
      queueMicrotask(() => server.emit('error', failure))
      return server
    })
    return server
  }), error => error === failure)
  assert.equal(reservations.length, 2)
  assert.ok(reservations.every(server => !server.listening && server.address() === null))
})
