// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { createDeploymentController } from '../../../../applications/deployment/src/delivery/deployment-controller.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest, ReleaseTool } from '../../../../../engineering/release/contracts/releases.js'

function release(componentId: string, version: string, declaredTool?: ReleaseTool): ReleaseManifest {
  return { componentId, version, hostApi: 'server-v2', dependencies: [], artifact: `${componentId}-${version}.tgz`,
    sha256: sha256(Buffer.from(`${componentId}@${version}`)), publisher: 'tool-push-owner', ...(declaredTool ? { tools: [declaredTool] } : {}) }
}

function installed(item: ReleaseManifest): ComponentState {
  return { id: item.componentId, type: 'feature', version: item.version, health: 'healthy', dependencies: item.dependencies,
    installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } }
}

interface FixtureOptions {
  applyTool?: boolean
  payloads?: Record<string, Buffer>
}

async function fixture(server: ComponentState[], releases: ReleaseManifest[], options: FixtureOptions = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-tool-push-'))
  const state = { current: { nodes: [], deployments: [], deploymentPreviews: [], deploymentReleaseSnapshots: [], deploymentAuditRecords: [], hostDeployments: [] },
    withStore: async (run: () => Promise<unknown>) => run(), save: async () => {} }
  const events: string[] = []
  const resources: Array<Record<string, string | boolean | number>> = []
  const toolReads: string[] = []
  const pushed = new Map<string, Buffer>()
  const preparations = new Map<string, { request: any; phase: string; installations: Record<string, unknown>; operations: never[]; admitted: boolean }>()
  const serverRecord = (id: string) => preparations.get(id)!
  const business: Record<string, unknown> = {
    prepareDeployment: async (input: any) => {
      events.push('prepare')
      const { artifacts: _, ...request } = input
      const record = { request, phase: 'ready', installations: {}, operations: [] as never[], admitted: false }
      preparations.set(input.preparationId, record)
      return structuredClone(record)
    },
    executeDeployment: async (id: string) => {
      const record = serverRecord(id)
      for (const item of record.request.host.components.filter((item: any) => item.change)) {
        const next = installed(item.release)
        const index = server.findIndex(component => component.id === next.id)
        if (index < 0) server.push(next); else server[index] = next
      }
      record.phase = 'completed'; record.admitted = true
      record.installations = Object.fromEntries(hostTransactionComponents(record.request.host).map(item => [item.release.componentId,
        server.find(component => component.id === item.release.componentId)?.installation ?? null]))
      events.push('execute')
      return structuredClone(record)
    },
    deployment: async (id: string) => structuredClone(serverRecord(id)),
    admitDeployment: async (id: string) => structuredClone(serverRecord(id)),
  }
  if (options.applyTool) business.applyTool = async (tool: { platform: string }, bytes: Buffer) => {
    events.push(`apply-tool:${tool.platform}`)
    pushed.set(tool.platform, bytes)
  }
  const controller = createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir, prepareTimeoutMs: 60_000,
    offlineAfterMs: 60_000, now: () => Date.parse('2026-09-23T00:00:00.000Z'),
    observe: { event(name: string, attributes: typeof resources[number]) { if (name === 'resource.window') resources.push(attributes) } }, runAdvance: async () => {},
    allowAutoConfirmCore: false, catalog: async () => ({ revision: 'f'.repeat(64), releases, baselineReleases: releases }),
    serverComponents: async () => server, artifactUrl: () => 'https://example.test/artifact',
    artifact: async (item: ReleaseManifest) => Buffer.from(`${item.componentId}@${item.version}`),
    toolArtifact: async (_release: ReleaseManifest, payload: { tarball: string; sha256: string }) => {
      toolReads.push(payload.sha256)
      const bytes = options.payloads?.[payload.sha256]
      if (!bytes) throw new Error(`unexpected tool payload request: ${payload.tarball}`)
      return bytes
    },
    business, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed',
  } as unknown as Parameters<typeof createDeploymentController>[0])
  const start = async (target: ReleaseManifest) => {
    const preview = await controller.preview({ nodeIds: [], targets: [{ componentId: target.componentId, version: target.version }], scope: 'server' }, 'owner')
    assert.ok(preview.plan)
    await controller.start(preview.id, 'owner')
    await controller.wake()
    return state.current.deployments.find((item: any) => item.requestId === preview.id) as unknown as {
      requestId: string
      hosts: Array<{ nodeId: string; phase: string; error?: string }>
    }
  }
  return { controller, state, server, events, resources, toolReads, pushed, dataDir, start,
    async close() { await controller.close(); await rm(dataDir, { recursive: true, force: true }) } }
}

const tool = (platforms: Record<string, { tarball: string; sha256: string }>): ReleaseTool =>
  ({ name: '@larksuite/cli', version: '1.0.96', entry: 'scripts/run.js', platforms })

caseTest('coordinated Service preparation pushes every declared tool platform before the artifact applies', {
  category: 'harness', reason: 'Exercises the Control-side tool delivery contract: digest-staged payloads reach apply-tool before prepareDeployment.',
}, async () => {
  const win32 = Buffer.from('lark-cli-win32-x64-payload'), linux = Buffer.from('lark-cli-linux-x64-payload')
  const current = release('service-a', '1.0.0'), next = release('service-a', '2.0.0', tool({
    'win32-x64': { tarball: 'lark-cli-win32-x64.tgz', sha256: sha256(win32) },
    'linux-x64': { tarball: 'lark-cli-linux-x64.tgz', sha256: sha256(linux) },
  }))
  const context = await fixture([installed(current)], [current, next], { applyTool: true,
    payloads: { [sha256(win32)]: win32, [sha256(linux)]: linux } })
  try {
    const execution = await context.start(next)
    assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
    assert.deepEqual(context.events, ['apply-tool:win32-x64', 'apply-tool:linux-x64', 'prepare', 'execute'])
    assert.equal(context.resources.length, 1)
    const [batch] = context.resources
    assert.equal(batch.site, 'prepare')
    assert.equal(batch.phase, 'plugins')
    assert.equal(batch.inputBytes, Buffer.byteLength('service-a@2.0.0'))
    assert.equal(batch.outputBytes, Buffer.from('service-a@2.0.0').toString('base64').length)
    assert.equal(batch.maxInFlight, 1)
    assert.equal(batch.errors, 0)
    assert.doesNotMatch(JSON.stringify(batch), /service-a|lark-cli|\.tgz/)
    assert.equal(context.pushed.get('win32-x64')!.toString(), 'lark-cli-win32-x64-payload')
    assert.equal(context.pushed.get('linux-x64')!.toString(), 'lark-cli-linux-x64-payload')
    assert.equal((await readFile(join(context.dataDir, 'deployment-tools', sha256(win32)))).toString(), 'lark-cli-win32-x64-payload')
    assert.equal((await readFile(join(context.dataDir, 'deployment-tools', sha256(linux)))).toString(), 'lark-cli-linux-x64-payload')
  } finally { await context.close() }
})

caseTest('staged tool payloads are content-addressed and reused across platforms and deployments', {
  category: 'harness', reason: 'The digest store must fetch each declared payload once and survive repeated deployments without re-reading the release source.',
}, async () => {
  const payload = Buffer.from('lark-cli-shared-payload'), digest = sha256(payload)
  const current = release('service-a', '1.0.0')
  const second = release('service-a', '2.0.0', tool({
    'win32-x64': { tarball: 'lark-cli-win32-x64.tgz', sha256: digest },
    'linux-x64': { tarball: 'lark-cli-linux-x64.tgz', sha256: digest },
  }))
  const third = release('service-a', '3.0.0', second.tools![0])
  const context = await fixture([installed(current)], [current, second, third], { applyTool: true, payloads: { [digest]: payload } })
  try {
    assert.equal((await context.start(second)).hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
    assert.equal((await context.start(third)).hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
    assert.deepEqual(context.toolReads, [digest], 'the release source is read exactly once per digest')
    assert.deepEqual(context.events.filter(item => item.startsWith('apply-tool')), ['apply-tool:win32-x64', 'apply-tool:linux-x64', 'apply-tool:win32-x64', 'apply-tool:linux-x64'])
  } finally { await context.close() }
})

caseTest('a torn or corrupted staged tool payload self-heals by re-fetching digest-verified bytes', {
  category: 'harness', reason: 'The digest-addressed stage must not wedge forever on a torn write: the next deployment re-fetches from the release source and replaces the bad copy.',
}, async () => {
  const payload = Buffer.from('lark-cli-payload'), value = sha256(payload)
  const current = release('service-a', '1.0.0')
  const next = release('service-a', '2.0.0', tool({ 'linux-x64': { tarball: 'lark-cli-linux-x64.tgz', sha256: value } }))
  const context = await fixture([installed(current)], [current, next], { applyTool: true, payloads: { [value]: payload } })
  try {
    await mkdir(join(context.dataDir, 'deployment-tools'), { recursive: true })
    await writeFile(join(context.dataDir, 'deployment-tools', value), Buffer.from('torn write'), { mode: 0o600 })
    const execution = await context.start(next)
    assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
    assert.equal(context.pushed.get('linux-x64')!.toString(), 'lark-cli-payload')
    assert.equal((await readFile(join(context.dataDir, 'deployment-tools', value))).toString(), 'lark-cli-payload',
      'the corrupted stage copy must be replaced by the re-fetched payload')
    assert.deepEqual(context.toolReads, [value], 'the release source is consulted again to heal the stage')
  } finally { await context.close() }
})

caseTest('a release declaring tools fails deployment when the Service has no apply-tool support', {
  category: 'harness', reason: 'Missing Service capability must fail the deployment explicitly instead of applying an artifact whose tools never arrive.',
}, async () => {
  const payload = Buffer.from('lark-cli-payload')
  const current = release('service-a', '1.0.0')
  const next = release('service-a', '2.0.0', tool({ 'linux-x64': { tarball: 'lark-cli-linux-x64.tgz', sha256: sha256(payload) } }))
  const context = await fixture([installed(current)], [current, next], { payloads: { [sha256(payload)]: payload } })
  try {
    const execution = await context.start(next)
    const host = execution.hosts.find(item => item.nodeId === 'server')!
    assert.equal(host.phase, 'failed')
    assert.match(host.error ?? '', /Service does not support declared tool delivery: service-a/)
    assert.deepEqual(context.events, [])
  } finally { await context.close() }
})

caseTest('a tool payload whose digest differs from the declaration fails deployment before Service preparation', {
  category: 'harness', reason: 'Digest verification must reject substituted payloads before anything reaches the Service.',
}, async () => {
  const payload = Buffer.from('lark-cli-payload')
  const current = release('service-a', '1.0.0')
  const next = release('service-a', '2.0.0', tool({ 'linux-x64': { tarball: 'lark-cli-linux-x64.tgz', sha256: 'e'.repeat(64) } }))
  const context = await fixture([installed(current)], [current, next], { applyTool: true, payloads: { ['e'.repeat(64)]: payload } })
  try {
    const execution = await context.start(next)
    const host = execution.hosts.find(item => item.nodeId === 'server')!
    assert.equal(host.phase, 'failed')
    assert.match(host.error ?? '', /prepared tool payload digest differs from the declared tool/)
    assert.deepEqual(context.events, [])
  } finally { await context.close() }
})
