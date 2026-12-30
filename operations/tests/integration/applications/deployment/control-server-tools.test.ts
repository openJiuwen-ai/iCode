// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../support/applications/deployment/remote-business-host.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import { buildToolTarball, syntheticArtifact, inventoryKeys, inventoryPlatform } from '../../../../../engineering/testing/tool-inventory-fixtures.js'
import type { ServerToolInventoryReport } from '../../../../../framework/shared/component-contracts/tool-inventory.js'

caseTest('Control exposes the Service tool inventory through the management API', { category: 'trace-contract', reason: 'Verifies the read-only passthrough chain Service GET /tools → Control GET /api/server-tools with the admin session boundary and the Service runtime identity attached.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-tool-inventory-control-'))
  const businessSha = 'd'.repeat(64)
  const business = await createBusinessHost({ dataDir: join(root, 'business'), token: 'management', callToken: 'business', publicKey: inventoryKeys.publicKey, pg: testPgOptions(), releaseIdentity: { version: '9.9.9', sha256: businessSha } })
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    const tool = await buildToolTarball(root, '@fixture/cli', '1.0.0', 'controlled')
    const headers: Record<string, string> = { 'content-type': 'application/json', authorization: 'Bearer management' }
    traceHeaders(headers)
    const pushed = await fetch(`${business.url}/components/apply-tool`, { method: 'POST', headers, body: JSON.stringify({ tool: { name: '@fixture/cli', version: '1.0.0', platform: inventoryPlatform, sha256: tool.sha }, tarball: tool.bytes.toString('base64') }) })
    assert.equal(pushed.status, 200, await pushed.text())
    const consumer = syntheticArtifact('tool-consumer-c', '1.0.0', tool.declare)
    const applied = await fetch(`${business.url}/components/apply`, { method: 'POST', headers, body: JSON.stringify({ release: consumer.release, artifact: consumer.bytes.toString('base64') }) })
    assert.equal(applied.status, 200, await applied.text())

    await mkdir(join(root, 'releases'))
    const controlServer = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir: join(root, 'releases'), initialAdmin: { username: 'owner', password: 'owner-password' },
      businessRuntime: new RemoteBusinessHost(business.url, 'management'), artifactArchiveDir: join(root, 'archive'), artifactArchiveOrigin: 'http://127.0.0.1:18089', artifactArchiveSigningKey: 'a'.repeat(43) })
    control = controlServer
    const login = await fetch(`${controlServer.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })
    const accessToken = ((await login.json()) as { accessToken: string }).accessToken

    assert.equal((await fetch(`${controlServer.url}/api/server-tools`)).status, 401, 'the inventory inherits the admin session boundary')
    const response = await fetch(`${controlServer.url}/api/server-tools`, { headers: { authorization: `Bearer ${accessToken}` } })
    assert.equal(response.status, 200)
    const report = await response.json() as ServerToolInventoryReport
    assert.deepEqual(report.service, { componentId: 'business-host', version: '9.9.9', sha256: businessSha })
    assert.equal(report.checkScope, 'entry-presence')
    const entry = report.installed.find(item => item.componentId === 'tool-consumer-c')!
    assert.equal(entry.name, '@fixture/cli')
    assert.equal(entry.sha256, tool.sha)
    assert.equal(entry.active, true)
    assert.equal(new Map(report.cached.map(payload => [payload.sha256, payload])).get(tool.sha)!.installedReferences, 1)
    assert.deepEqual(report.issues, [])
  } finally {
    await control?.close()
    await business.close()
    await rm(root, { recursive: true, force: true })
  }
})
