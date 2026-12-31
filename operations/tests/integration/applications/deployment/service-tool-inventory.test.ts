// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { telemetryReceiver } from '../../../../../engineering/testing/telemetry-receiver.js'
import { bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import type { ToolInventory } from '../../../../../framework/shared/component-contracts/tool-inventory.js'
import { buildToolTarball, syntheticArtifact, inventoryKeys as keys, inventoryPlatform as platform } from '../../../../../engineering/testing/tool-inventory-fixtures.js'

flowTest('the Service tool inventory separates installed, retained, cached-only and anomalous tool state', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-tool-inventory-'))
  const receiver = await telemetryReceiver()
  const options = { dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, pg: testPgOptions(), controlUrl: receiver.url }
  const app = await createBusinessHost(options)
  const getTools = async (baseUrl: string, credential?: string) => {
    const headers: Record<string, string> = {}
    if (credential !== undefined) headers.authorization = `Bearer ${credential}`
    traceHeaders(headers)
    const response = await fetch(`${baseUrl}/tools`, { headers })
    return { status: response.status, body: response.status === 200 ? await response.json() as ToolInventory : undefined }
  }
  const push = async (name: string, version: string, bytes: Buffer, sha: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${options.token}` }
    traceHeaders(headers)
    const response = await fetch(`${app.url}/components/apply-tool`, { method: 'POST', headers, body: JSON.stringify({ tool: { name, version, platform, sha256: sha }, tarball: bytes.toString('base64') }) })
    return response.status
  }
  const install = async (componentId: string, version: string, bytes: Buffer, release: Record<string, unknown>) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${options.token}` }
    traceHeaders(headers)
    const response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> }
  }
  try {
    await flow.precondition('a host without tools reports an explicit empty inventory behind the management boundary', async (assert: Assertions) => {
      assert.equal((await getTools(app.url)).status, 401, 'the inventory requires the management token')
      assert.equal((await getTools(app.url, options.callToken)).status, 401, 'the business call token must not read the inventory')
      const empty = await getTools(app.url, options.token)
      assert.equal(empty.status, 200)
      assert.deepEqual(empty.body, { checkScope: 'entry-presence', installed: [], cached: [], issues: [] })
    })

    const sharedV1 = await buildToolTarball(root, '@fixture/cli', '1.0.0', 'shared-one')
    const sharedV2 = await buildToolTarball(root, '@fixture/cli', '2.0.0', 'shared-two')
    const orphan = await buildToolTarball(root, '@fixture/orphan-cli', '1.0.0', 'cached-only')
    await flow.precondition('payload pushes fill the digest-addressed store before any component installs them', async (assert: Assertions) => {
      for (const payload of [sharedV1, sharedV2, orphan]) assert.equal(await push(payload.declare[0]!.name, payload.declare[0]!.version, payload.bytes, payload.sha), 200)
    })

    const consumerA1 = syntheticArtifact('tool-consumer-a', '1.0.0', sharedV1.declare)
    const consumerB1 = syntheticArtifact('tool-consumer-b', '1.0.0', sharedV1.declare)
    const consumerA2 = syntheticArtifact('tool-consumer-a', '2.0.0', sharedV2.declare)
    await flow.precondition('two components install the shared payload and an upgrade retains the previous version', async (assert: Assertions) => {
      for (const [componentId, version, artifact] of [['tool-consumer-a', '1.0.0', consumerA1], ['tool-consumer-b', '1.0.0', consumerB1], ['tool-consumer-a', '2.0.0', consumerA2]] as const) {
        const applied = await install(componentId, version, artifact.bytes, artifact.release)
        assert.equal(applied.status, 200, `installing ${componentId}@${version} failed: ${JSON.stringify(applied.body)}`)
      }
    })

    const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { inventoried: { event: 'service.tools.inventory' } } })
    await observed.checkpoint('inventoried', (assert: Assertions) => observed.run(async () => {
      const inventory = await getTools(app.url, options.token)
      assert.equal(inventory.status, 200)
      assert.equal(inventory.body!.checkScope, 'entry-presence')
      assert.equal(inventory.body!.installed.length, 3)
      const retained = inventory.body!.installed.find(entry => entry.componentId === 'tool-consumer-a' && entry.componentVersion === '1.0.0')!
      assert.equal(retained.active, false, 'the superseded version directory is retained for rollback, not active')
      assert.equal(retained.host, 'service')
      assert.equal(retained.name, '@fixture/cli')
      assert.equal(retained.version, '1.0.0')
      assert.equal(retained.platform, platform)
      assert.equal(retained.sha256, sharedV1.sha)
      assert.equal(retained.entry, 'scripts/run.js')
      assert.ok(!Number.isNaN(Date.parse(retained.installedAt)))
      assert.deepEqual(retained.checks, { entryPresent: true })
      const sharing = inventory.body!.installed.find(entry => entry.componentId === 'tool-consumer-b' && entry.componentVersion === '1.0.0')!
      assert.equal(sharing.sha256, sharedV1.sha, 'the same payload shared by two components stays a separate install entry')
      assert.equal(sharing.active, true)
      assert.equal(sharing.checks.entryPresent, true)
      const upgraded = inventory.body!.installed.find(entry => entry.componentId === 'tool-consumer-a' && entry.componentVersion === '2.0.0')!
      assert.equal(upgraded.version, '2.0.0', 'a different tool version coexists instead of merging by name')
      assert.equal(upgraded.sha256, sharedV2.sha)
      assert.equal(upgraded.active, true)
      const bySha = new Map(inventory.body!.cached.map(payload => [payload.sha256, payload]))
      assert.equal(bySha.get(sharedV1.sha)!.installedReferences, 2, 'the shared payload references both component installs')
      assert.equal(bySha.get(sharedV2.sha)!.installedReferences, 1)
      assert.equal(bySha.get(orphan.sha)!.installedReferences, 0, 'a payload that was only pushed never appears among installed entries')
      assert.equal(inventory.body!.installed.some(entry => entry.sha256 === orphan.sha), false)
      assert.equal(bySha.get(orphan.sha)!.sizeBytes, orphan.bytes.length)
      assert.ok(!Number.isNaN(Date.parse(bySha.get(orphan.sha)!.cachedAt)))
      assert.deepEqual(inventory.body!.issues, [])
    }))

    await flow.precondition('a missing receipt entry file is reported as an anomaly, not a healthy install', async (assert: Assertions) => {
      await rm(join(root, 'server-components', 'tool-consumer-b', '1.0.0', 'node_modules', '@fixture', 'cli', 'scripts', 'run.js'))
      const inventory = await getTools(app.url, options.token)
      const broken = inventory.body!.installed.find(entry => entry.componentId === 'tool-consumer-b')!
      assert.deepEqual(broken.checks, { entryPresent: false })
      const issue = inventory.body!.issues.find(item => item.componentId === 'tool-consumer-b')!
      assert.equal(issue.kind, 'entry-check-failed')
      assert.equal(issue.componentVersion, '1.0.0')
      assert.match(issue.message, /missing on disk/)
      assert.equal(inventory.body!.installed.filter(entry => entry.checks.entryPresent).length, 2, 'unrelated installs stay healthy')
    })

    await flow.precondition('an unreadable receipt surfaces as an issue instead of an empty or shrunk-silent inventory', async (assert: Assertions) => {
      await writeFile(join(root, 'server-components', 'tool-consumer-a', '1.0.0', '.host', 'tools.json'), '{not-json', 'utf8')
      const inventory = await getTools(app.url, options.token)
      const issue = inventory.body!.issues.find(item => item.kind === 'receipt-unreadable')!
      assert.equal(issue.componentId, 'tool-consumer-a')
      assert.equal(issue.componentVersion, '1.0.0')
      assert.equal(inventory.body!.installed.some(entry => entry.componentId === 'tool-consumer-a' && entry.componentVersion === '1.0.0'), false)
      assert.equal(inventory.body!.installed.length, 2)
      assert.equal(new Map(inventory.body!.cached.map(payload => [payload.sha256, payload])).get(sharedV1.sha)!.installedReferences, 1, 'only the surviving install still references the shared payload')
    })

    await flow.precondition('the inventory survives a host restart because it reads disk truth', async (assert: Assertions) => {
      await app.close()
      const restarted = await createBusinessHost(options)
      try {
        const inventory = await getTools(restarted.url, options.token)
        assert.equal(inventory.status, 200)
        assert.equal(inventory.body!.installed.length, 2, 'receipt-backed installs survive the restart')
        assert.equal(inventory.body!.installed.every(entry => entry.active), true, 'restored versions are active again')
        assert.equal(inventory.body!.installed.find(entry => entry.componentId === 'tool-consumer-b')!.checks.entryPresent, true, 'restore re-extracts the entry from the immutable store')
        assert.equal(inventory.body!.issues.some(item => item.kind === 'receipt-unreadable'), true, 'the corrupted retained receipt is still reported')
      } finally {
        await restarted.close()
      }
    })
  } finally {
    await app.close().catch(() => undefined)
    await receiver.close()
    await rm(root, { recursive: true, force: true })
  }
})
