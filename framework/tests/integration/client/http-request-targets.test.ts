// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { once } from 'node:events'
import { createConnection } from 'node:net'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'

const credential = 'request-target-credential'

const rejectedTargets = ['//[', 'http://[', '//', 'http://']

async function rawRequest(port: number, target: string): Promise<string> {
  const socket = createConnection({ host: '127.0.0.1', port })
  let received = ''
  socket.setEncoding('latin1')
  socket.on('data', chunk => { received += chunk })
  socket.on('error', () => { })
  try {
    await once(socket, 'connect')
    socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)
    await Promise.race([once(socket, 'close'), new Promise(resolve => setTimeout(resolve, 3_000))])
  } finally {
    socket.destroy()
  }
  return received
}

caseTest('Core answers an unparsable request target with 400 and keeps serving', {
  category: 'unit', reason: 'The HTTP boundary is an independent protocol contract: an unparsable target must not become an unhandled rejection that terminates Core.', timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-target-'))
  const core = await startCore({ port: 0, credential, dataDir: root })
  try {
    for (const target of rejectedTargets) {
      checkpoint.match(await rawRequest(core.port, target), /^HTTP\/1\.1 400/, `Core must reject target ${JSON.stringify(target)}`)
    }
    const health = await fetch(`http://127.0.0.1:${core.port}/health`).then(response => response.json()) as { status?: string; pid?: number }
    checkpoint.equal(health.status, 'healthy')
    checkpoint.equal(health.pid, process.pid)
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon answers an unparsable request target with 400 and keeps supervising', {
  category: 'unit', reason: 'The Daemon supervises Core; a malformed request target must not exit the supervisor and trigger the Runner restart loop.', timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-target-'))
  const corePort = await freePort()
  const daemon = await startDaemon({ port: 0, corePort, credential, dataDir: root })
  try {
    for (const target of rejectedTargets) {
      checkpoint.match(await rawRequest(daemon.port, target), /^HTTP\/1\.1 400/, `Daemon must reject target ${JSON.stringify(target)}`)
    }
    const health = await fetch(`http://127.0.0.1:${daemon.port}/health`).then(response => response.json()) as { status?: string; pid?: number }
    checkpoint.equal(health.status, 'healthy')
    checkpoint.equal(health.pid, process.pid)
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Gateway answers an unparsable request target with 400 and keeps proxying', {
  category: 'unit', reason: 'The browser-facing Gateway owns the first HTTP boundary; a malformed target must be rejected before any Core forwarding.', timeout: 60_000,
}, async () => {
  const core = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}') })
  core.listen(0, '127.0.0.1')
  await once(core, 'listening')
  const corePort = (core.address() as { port: number }).port
  const gateway = startUiServer(0, `http://127.0.0.1:${corePort}`)
  await once(gateway, 'listening')
  const port = (gateway.address() as { port: number }).port
  try {
    for (const target of rejectedTargets) {
      checkpoint.match(await rawRequest(port, target), /^HTTP\/1\.1 400/, `Gateway must reject target ${JSON.stringify(target)}`)
    }
    const health = await fetch(`http://127.0.0.1:${port}/health`).then(response => response.json()) as { status?: string }
    checkpoint.equal(health.status, 'healthy')
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>(resolve => gateway.close(() => resolve()))
    await gateway.closeTrace()
    core.closeAllConnections()
    await new Promise<void>(resolve => core.close(() => resolve()))
  }
})

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}
