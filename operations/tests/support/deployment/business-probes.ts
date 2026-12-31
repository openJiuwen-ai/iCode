// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sha256 } from '../../../../engineering/release/src/releases.js'
import { isDeepStrictEqual } from 'node:util'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export function acceptanceOptionalScenario(remote: boolean) {
  const definition = {
    schemaVersion: 1, id: 'native-acceptance-workflow', title: 'Native acceptance', taskTypes: ['acceptance'],
    standards: [{ id: 'analysis', version: '1.0.0', nodeType: 'task-analysis', purpose: 'Analyze a local workflow definition',
      roles: { responsible: ['owner'], participants: [], confirmers: ['owner'] }, inputs: {},
      outputs: { conclusion: { type: 'string', required: true, description: 'Verification result' } },
      configuration: {}, guidance: ['Review the definition'], completion: ['Return the result'],
      confirmation: ['Confirm the result'], display: { icon: 'work', fields: ['conclusion'] } }],
    nodes: [{ id: 'analysis', title: '任务分析', standard: { id: 'analysis', version: '1.0.0' }, configuration: {}, join: 'all', inputs: {} }],
    edges: [],
  }
  const source = `export default defineWorkflow(${JSON.stringify(definition)});`
  const expectedManifest = { ...definition, source: { language: 'collaboration-ts-v1', sha256: sha256(Buffer.from(source)) } }
  const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value !== null && typeof value === 'object' ? `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}` : JSON.stringify(value)
  const expectedManifestSha256 = sha256(Buffer.from(canonical(expectedManifest)))
  return {
    componentId: remote ? 'hook-writer-git' : 'team-collaboration',
    assertAbsent(plan: { artifacts: Array<{ componentId: string }> }) {
      if (plan.artifacts.some(item => item.componentId === this.componentId)) throw new Error(`optional-plugin acceptance requires a nondefault initial plan: ${this.componentId}`)
    },
    async probe(call: (componentId: string, input: unknown) => Promise<{ result: any }>, release: ReleaseManifest) {
      if (release.componentId !== this.componentId) throw new Error('optional acceptance probe differs from its frozen member')
      if (remote) {
        const hookWriter = await call(this.componentId, { action: 'hook-writer.targets' })
        if (!Array.isArray(hookWriter.result?.targets)) throw new Error(`optional acceptance business probe failed: ${this.componentId}`)
        const { result } = await call('collaboration-workflow', { action: 'definition.validate', source })
        const { manifestSha256, ...manifest } = result?.manifest ?? {}
        if (result?.valid !== true || !isDeepStrictEqual(result.diagnostics, []) || manifestSha256 !== expectedManifestSha256
          || !isDeepStrictEqual(manifest, expectedManifest)) {
          throw new Error('default acceptance business probe failed: collaboration-workflow')
        }
        return result
      }
      const { result } = await call(this.componentId, { action: 'status' })
      if (result?.available !== true) throw new Error(`optional acceptance business probe failed: ${this.componentId}`)
      return result
    },
  }
}
