// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { ObserveService } from '../../../../shared/plugin-contracts/observation.js'
import type { PluginRetirementInstruction } from '../../../../../operations/applications/deployment/contracts/plugin-retirement.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import { pluginRetirementTargets, assertRetiredInstallation } from '../../../../../operations/applications/deployment/src/plugin-retirement.js'

export async function applyPluginRetirement(input: PluginRetirementInstruction, host: {
  components(): ComponentState[]
  owns(componentId: string): boolean
  disable(componentId: string): Promise<unknown>
  observe: ObserveService
}) {
  if (!input || typeof input !== 'object' || !['candidateId,installations,requestId,retirements', 'catalogRevision,installations,requestId,retirements',
    'candidateId,installations,replacements,requestId,retirements', 'catalogRevision,installations,replacements,requestId,retirements'].includes(Object.keys(input).sort().join())
    || typeof input.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(input.requestId) || (input.candidateId === undefined ? typeof input.catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.catalogRevision) : typeof input.candidateId !== 'string' || !/^[a-f0-9]{64}$/.test(input.candidateId))
    || !input.installations || typeof input.installations !== 'object' || Array.isArray(input.installations)) throw new Error('invalid plugin retirement instruction')
  const replacements = input.replacements
  if (replacements !== undefined && (typeof replacements !== 'object' || Array.isArray(replacements)
    || Object.keys(replacements).some(id => !/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) || Object.values(replacements).some(value => !Array.isArray(value)))) throw new Error('invalid plugin retirement instruction')
  const retirements = checkedPluginRetirements(input.retirements, new Set())
  if (retirements.some(item => item.host !== 'core') || Object.keys(input.installations).some(id => !retirements.some(item => item.componentId === id))) throw new Error('invalid client retirement scope')
  await host.observe.run('client.plugin.retirement', { 'deployment.request_id': input.requestId, candidateId: input.candidateId }, async operation => {
    const components = host.components()
    for (const declaration of retirements) {
      const actual = components.find(item => item.id === declaration.componentId), expected = input.installations[declaration.componentId]
      if (!expected || !actual?.installation || actual.version !== expected.version || actual.installation.version !== expected.version
        || actual.installation.artifactSha256 !== expected.artifactSha256 || actual.installation.digest !== expected.digest) throw new Error(`retirement installation changed: ${declaration.componentId}`)
      if (host.owns(declaration.componentId)) throw new Error(`retirement waits for the active deployment: ${declaration.componentId}`)
    }
    for (const before of pluginRetirementTargets({ retirements, replacements, components: [] }, components, 'core')) {
      await host.disable(before.id)
      assertRetiredInstallation(before, host.components().find(item => item.id === before.id))
      operation.event('client.plugin.retired', { 'target.componentId': before.id, 'target.version': before.version, data: 'retained' })
    }
  })
}
