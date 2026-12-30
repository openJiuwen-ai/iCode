// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Assertions } from '../../../../../engineering/testing/flow-test.js'
import { createServer } from 'node:http'
import { executeManagement } from '../../../../client/installation/src/management/execute.js'
import type { ManagedInstallation } from '../../../../client/installation/src/management/installation.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { flowTest } from '../../../../../engineering/testing/flow-test.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../../../observability/telemetry/src/otlp.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

for (const fail of [false, true]) flowTest(`management status has a correlated ${fail ? 'failure' : 'success'} lifecycle`, { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const collector = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const body = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding']).toString('utf8')
    const signal = request.url?.endsWith('/v1/traces') ? 'traces' : 'logs'
    records.push(...decodeTeamsOtlp(JSON.parse(body), signal, 'flow-node'))
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
  })
  await new Promise<void>(resolve => collector.listen(0, '127.0.0.1', resolve))
  try {
    const address = collector.address()
    if (!address || typeof address === 'string') throw new Error('collector has no TCP address')
    const installation: ManagedInstallation = {
      root: '/test-owned-installation', profile: 'test', ports: { core: address.port, daemon: 1, gateway: 2 },
      binding: { schemaVersion: 1, root: '/test-owned-installation', profile: 'test', platform: 'darwin', scope: 'user', owner: '501', serviceDirectory: '/test-agents', commandPath: '/test-command' },
      telemetry: { credential: 'test-credential', nodeId: 'flow-node', version: '1.0.0' },
    }
    const operation = flow.operation({
      name: 'client.management.status', componentId: 'cli', terminal: fail ? 'error' : 'ok', read: () => records,
      operationId: () => records.find(record => record.name === 'operation.started')?.operationId,
      checkpoints: { status: { event: `client.management.phase.${fail ? 'failed' : 'completed'}`, attributes: { phase: 'status' } } },
    })
    await operation.checkpoint('status', async (assert: Assertions) => {
      const run = () => executeManagement(installation, 'status', {
        services: {
          async inspect() {
            if (fail) throw new Error('service inspection rejected')
            return [{ name: 'daemon', state: 'running', detail: '' }, { name: 'gateway', state: 'running', detail: '' }]
          },
          async start() {}, async stop() {}, async owns() { return true }, async stopped() { return false },
        },
        probe: { async health(port) { return { healthy: true, pid: port, detail: '' } }, async listening() { return true } },
      })
      if (fail) await assert.rejects(run(), /service inspection rejected/)
      else {
        const result = await run()
        assert.ok('healthy' in result && result.healthy)
        assert.equal(result.profile, 'test')
      }
    })
  } finally { await closeTestServer(collector) }
})
