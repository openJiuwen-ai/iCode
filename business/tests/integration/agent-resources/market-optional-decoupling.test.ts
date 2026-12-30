// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { ClientComponentInfo, ClientComponents } from '../../../../framework/shared/plugin-contracts/client-components.js'

;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

const projectRoot = resolve(import.meta.dirname, '../../../..')

interface AgentResourcesService {
  call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>): Promise<any>
}

function makeComponents(activeIds: readonly string[]): ClientComponents {
  const entries: ClientComponentInfo[] = activeIds.map(id => ({
    id,
    type: 'feature',
    version: '1.0.0',
    active: true,
  }))
  return {
    getSnapshot: () => ({
      contractVersion: 1,
      revision: 1,
      ready: true,
      components: entries,
    }),
    subscribe: () => () => {},
  }
}

async function createResourcesPlugin(t: TestContext, dataDir: string, activeMarkets: readonly string[]) {
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  const { context } = observedTestContext('resource-optional-markets')
  t.after(() => context.fiber.dispose())
  await agentResources(context, { dataDir, components: makeComponents(activeMarkets) })
  return context.get('agent-resources') as AgentResourcesService
}

function createPeerRecorder() {
  const calls: Array<{ pluginId: string; input: any }> = []
  const peer = async (pluginId: string, input: any): Promise<unknown> => {
    calls.push({ pluginId, input })
    if (pluginId === 'account-access') {
      if (input.action === 'request-identity') {
        return { contractVersion: 1, subject: 'tester', serviceBindingId: 'sha256:test-service' }
      }
      return {}
    }
    if (pluginId === 'mcp-market') {
      if (input.action === 'market.list') {
        return {
          state: 'ok',
          items: [{ remoteId: 'mcp-1', publisherId: 'pub-1', name: 'Demo MCP', version: '1.0.0', description: 'MCP entry' }],
          total: 1,
        }
      }
      if (input.action === 'market.login') return { state: 'ok' }
      throw new Error(`Unexpected mcp-market action: ${String(input.action)}`)
    }
    if (pluginId === 'skill-market') {
      if (input.action === 'market.list') {
        return {
          state: 'ok',
          items: [{ remoteId: 'skill-1', skillId: 'skill-1', name: 'Demo Skill', version: '1.0.0', description: 'Skill entry' }],
          total: 1,
        }
      }
      if (input.action === 'market.login') return { state: 'ok' }
      throw new Error(`Unexpected skill-market action: ${String(input.action)}`)
    }
    throw new Error(`Unexpected peer call: ${pluginId}`)
  }
  return { calls, peer }
}

caseTest('agent-resources manifest marks mcp-market and skill-market dependencies optional', {
  category: 'harness',
  reason: 'Verifies authored manifest optionality for both enterprise market plugins.',
}, async () => {
  const manifest = JSON.parse(await readFile(resolve(projectRoot, 'business/domain/agent-resources/manifest.json'), 'utf8')) as {
    client: { dependencies: Array<{ componentId: string; optional?: boolean }> }
  }
  const mcpDep = manifest.client.dependencies.find(d => d.componentId === 'mcp-market')
  const skillDep = manifest.client.dependencies.find(d => d.componentId === 'skill-market')
  assert.equal(mcpDep?.optional, true)
  assert.equal(skillDep?.optional, true)
})

caseTest('agent-resources operates cleanly with 0 markets installed and rejects absent market operations without calling peers', {
  category: 'unit',
  reason: 'Tri-state 0-market verification ensures local flows stay healthy while absent markets return explicit unavailable diagnostics or errors without invoking peer calls.',
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-resources-0-markets-'))
  try {
    const service = await createResourcesPlugin(t, dataDir, [])
    const { calls, peer } = createPeerRecorder()

    const local = await service.call({ action: 'local.list' }, peer)
    assert.ok(local && typeof local === 'object')

    const rawMcp = await service.call({ action: 'market.list', kind: 'mcp' }, peer)
    assert.equal(rawMcp.state, 'unavailable')
    assert.match(rawMcp.message, /mcp-market/)

    const rawSkill = await service.call({ action: 'market.list', kind: 'skill' }, peer)
    assert.equal(rawSkill.state, 'unavailable')
    assert.match(rawSkill.message, /skill-market/)

    const acqMcp = await service.call({ action: 'market.list', view: 'acquisition', kind: 'mcp' }, peer)
    assert.equal(acqMcp.state, 'unavailable')
    assert.equal(acqMcp.guard, 'acquisition-page-v1')
    assert.match(acqMcp.message, /mcp-market/)

    const acqSkill = await service.call({ action: 'market.list', view: 'acquisition', kind: 'skill' }, peer)
    assert.equal(acqSkill.state, 'unavailable')
    assert.equal(acqSkill.guard, 'acquisition-page-v1')
    assert.match(acqSkill.message, /skill-market/)

    await assert.rejects(
      service.call({ action: 'market.login', kind: 'mcp', account: 'u', password: 'p' }, peer),
      /mcp-market/,
    )
    await assert.rejects(
      service.call({ action: 'market.login', kind: 'skill', account: 'u', password: 'p' }, peer),
      /skill-market/,
    )
    await assert.rejects(
      service.call({ action: 'resource.subscribe', kind: 'mcp', remoteId: 'mcp-1', publisherId: 'pub-1' }, peer),
      /mcp-market/,
    )
    await assert.rejects(
      service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'skill-1', skillId: 'skill-1' }, peer),
      /skill-market/,
    )

    assert.equal(calls.some(c => c.pluginId === 'mcp-market' || c.pluginId === 'skill-market'), false)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('agent-resources operates cleanly with 1 market installed and isolates the missing market', {
  category: 'unit',
  reason: 'Tri-state 1-market verification ensures either mcp-market or skill-market functions independently while the absent market reports unavailable without peer invocation.',
}, async t => {
  const dirSkillOnly = await mkdtemp(join(tmpdir(), 'agent-resources-skill-only-'))
  const dirMcpOnly = await mkdtemp(join(tmpdir(), 'agent-resources-mcp-only-'))
  try {
    const skillOnly = await createResourcesPlugin(t, dirSkillOnly, ['skill-market'])
    const recSkill = createPeerRecorder()

    const skillPage = await skillOnly.call({ action: 'market.list', kind: 'skill' }, recSkill.peer)
    assert.equal(skillPage.state, 'ok')
    assert.equal(skillPage.items.length, 1)

    const mcpPage = await skillOnly.call({ action: 'market.list', view: 'acquisition', kind: 'mcp' }, recSkill.peer)
    assert.equal(mcpPage.state, 'unavailable')
    assert.match(mcpPage.message, /mcp-market/)

    await assert.rejects(
      skillOnly.call({ action: 'resource.subscribe', kind: 'mcp', remoteId: 'mcp-1', publisherId: 'pub-1' }, recSkill.peer),
      /mcp-market/,
    )
    assert.equal(recSkill.calls.some(c => c.pluginId === 'skill-market'), true)
    assert.equal(recSkill.calls.some(c => c.pluginId === 'mcp-market'), false)

    const mcpOnly = await createResourcesPlugin(t, dirMcpOnly, ['mcp-market'])
    const recMcp = createPeerRecorder()

    const mcpOk = await mcpOnly.call({ action: 'market.list', kind: 'mcp' }, recMcp.peer)
    assert.equal(mcpOk.state, 'ok')
    assert.equal(mcpOk.items.length, 1)

    const skillAbsent = await mcpOnly.call({ action: 'market.list', view: 'acquisition', kind: 'skill' }, recMcp.peer)
    assert.equal(skillAbsent.state, 'unavailable')
    assert.match(skillAbsent.message, /skill-market/)

    await assert.rejects(
      mcpOnly.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'skill-1', skillId: 'skill-1' }, recMcp.peer),
      /skill-market/,
    )
    assert.equal(recMcp.calls.some(c => c.pluginId === 'mcp-market'), true)
    assert.equal(recMcp.calls.some(c => c.pluginId === 'skill-market'), false)
  } finally {
    await rm(dirSkillOnly, { recursive: true, force: true })
    await rm(dirMcpOnly, { recursive: true, force: true })
  }
})

caseTest('agent-resources routes to both mcp-market and skill-market when both are active', {
  category: 'unit',
  reason: 'Tri-state both-markets verification confirms full market routing for list and login when both optional market plugins are active.',
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-resources-both-markets-'))
  try {
    const service = await createResourcesPlugin(t, dataDir, ['mcp-market', 'skill-market'])
    const { calls, peer } = createPeerRecorder()

    const mcpList = await service.call({ action: 'market.list', kind: 'mcp' }, peer)
    assert.equal(mcpList.state, 'ok')
    assert.equal(mcpList.items[0].remoteId, 'mcp-1')

    const skillList = await service.call({ action: 'market.list', kind: 'skill' }, peer)
    assert.equal(skillList.state, 'ok')
    assert.equal(skillList.items[0].remoteId, 'skill-1')

    const mcpLogin = await service.call({ action: 'market.login', kind: 'mcp', account: 'u', password: 'p' }, peer)
    assert.equal(mcpLogin.state, 'ok')

    const skillLogin = await service.call({ action: 'market.login', kind: 'skill', account: 'u', password: 'p' }, peer)
    assert.equal(skillLogin.state, 'ok')

    assert.equal(calls.filter(c => c.pluginId === 'mcp-market').length, 2)
    assert.equal(calls.filter(c => c.pluginId === 'skill-market').length, 2)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
