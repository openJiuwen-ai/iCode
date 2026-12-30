// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { sourceComponentIds, sourceInputs, sourceVersionDeclarations, type IncrementalPlan, type PlannedComponent } from './incremental-plan.js'
import { parseReleaseRequest, releaseComponentIds, type ReleaseRequest } from './src/release-request.js'
import { fixedTestSourceSelection } from './component-source-selection.js'
import { assertSharedContractHostsSelected, SHARED_CONTRACT_HOST_IDS } from './shared-contract-guard.js'
import { sha256 } from './src/releases.js'

export type ComponentReleasePlan = IncrementalPlan & { registry: string; testBasis?: { mainCommit: string; baseCommit: string } }
export const ordinaryComponentIds = releaseComponentIds.filter(id => !['server-runtime', 'server-deployment'].includes(id))
const completeScopes = new Set(['all', 'catalog', 'client-full', 'server-full'])
const digest = /^[a-f0-9]{64}$/

export function componentPlanIdentity(plan: Pick<ComponentReleasePlan, 'request' | 'sourceCommit' | 'buildNumber' | 'registry' | 'new' | 'testBasis'>): string {
  return sha256(Buffer.from(JSON.stringify({ request: plan.request, sourceCommit: plan.sourceCommit, registry: plan.registry,
    buildNumber: plan.buildNumber, ...('testBasis' in plan ? { testBasis: plan.testBasis } : {}), components: plan.new.map(({ componentId, version, inputSha256 }) => ({ componentId, version, inputSha256 })) })))
}

export function checkedComponentReleasePlan(value: unknown): ComponentReleasePlan {
  const plan = value as ComponentReleasePlan
  if (!plan || plan.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(plan.sourceCommit) || !/^[1-9]\d*$/.test(plan.buildNumber ?? '')
    || !Array.isArray(plan.new) || !Array.isArray(plan.reuse) || plan.reuse.length || plan.existingCombinationId || plan.verificationMembers || plan.baselineId
    || plan.projectDefault !== false || !Array.isArray(plan.runtimes) || plan.runtimes.length || !Number.isFinite(Date.parse(plan.createdAt))) throw new Error('invalid frozen component release plan')
  const request = parseReleaseRequest(['--ref', plan.request?.ref, '--channel', plan.request?.channel, '--scope', plan.request?.scope,
    ...(plan.request?.testIteration ? ['--test-iteration', plan.request.testIteration] : [])])
  if (completeScopes.has(request.scope) || !isDeepStrictEqual(request, plan.request)) throw new Error('component batch has an invalid selection')
  const registry = new URL(plan.registry)
  if (!['http:', 'https:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash || registry.href !== plan.registry) throw new Error('invalid component batch registry')
  const selected = request.scope === 'components' ? sourceComponentIds(plan.sourceCommit) : request.components
  if (new Set(plan.new.map(item => item.componentId)).size !== plan.new.length || plan.new.some(item => !selected.includes(item.componentId)
    || !/^\d+\.\d+\.\d+(?:-test\.[1-9]\d*)?$/.test(item.version) || !digest.test(item.inputSha256)
    || !Array.isArray(item.reason) || item.reuse || request.channel === 'prod' && item.version.includes('-')
    || request.channel === 'test' && !item.version.endsWith(`-test.${request.testIteration ?? plan.buildNumber}`))) throw new Error('invalid component batch targets')
  if (request.channel === 'test' && (!plan.testBasis || ![plan.testBasis.mainCommit, plan.testBasis.baseCommit].every(value => /^[a-f0-9]{40}$/.test(value)))) throw new Error('fixed TEST Git basis required')
  if (plan.operationKey !== componentPlanIdentity(plan)) throw new Error('component batch input identity differs')
  return plan
}

export function changedMainVersions(source: string, git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', timeout: 120_000 }).trim()) {
  if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('fixed main source required')
  const current = JSON.parse(git(['show', `${source}:engineering/release/versions.json`]))
  const previous = JSON.parse(git(['show', `${source}^:engineering/release/versions.json`]))
  return Object.fromEntries(Object.entries(current.components as Record<string, string>).filter(([id, version]) => previous.components?.[id] !== version))
}

export async function prepareComponentReleasePlan(input: {
  request: ReleaseRequest; sourceCommit: string; registry: string; buildNumber: string; testSelection?: ReturnType<typeof fixedTestSourceSelection>
  inputAnalysis?: { cacheDirectory?: string; onMetrics?: (text: string) => void }
  readArchived?: (targets: Array<{ componentId: string; version: string }>) => Promise<Set<string>>
  readInputs?: typeof sourceInputs; versions?: Record<string, string>; mainVersions?: Record<string, string>
}): Promise<ComponentReleasePlan> {
  const { request, sourceCommit } = input
  if (completeScopes.has(request.scope)) throw new Error('stage one requires a component selection')
  const requested = request.scope === 'components' ? releaseComponentIds : request.components
  const changed = request.channel === 'prod' ? input.mainVersions ?? changedMainVersions(sourceCommit) : undefined
  const testSelection = request.channel === 'test' ? input.testSelection ?? fixedTestSourceSelection(sourceCommit) : undefined
  let selected = changed ? requested.filter(id => Object.hasOwn(changed, id))
    : request.scope === 'components' ? requested.filter(id => testSelection!.components.includes(id)) : requested
  const readInputs = input.readInputs ?? sourceInputs
  if (testSelection) {
    await assertSharedContractHostsSelected({
      sourceCommit,
      selected,
      candidateHostIds: SHARED_CONTRACT_HOST_IDS.filter(id => releaseComponentIds.includes(id)),
      unownedSources: testSelection.unownedSources,
      ambiguousSources: testSelection.ambiguousSources,
      readInputs,
      inputAnalysis: input.inputAnalysis,
    })
    if (testSelection.unownedSources.length || testSelection.ambiguousSources.length) {
      console.log(`Source paths need an explicit publication scope: ${JSON.stringify({ unowned: testSelection.unownedSources, overlapping: testSelection.ambiguousSources })}; use --scope COMPONENT_ID[,COMPONENT_ID] when publishing these sources`)
    }
  }

  if (changed && selected.length && input.readArchived) {
    const archived = await input.readArchived(selected.map(componentId => ({ componentId, version: changed[componentId]! })))
    selected = selected.filter(id => !archived.has(id))
  }
  const versions = input.versions ?? (request.channel === 'test' ? (await sourceVersionDeclarations(sourceCommit)).components : {})
  const current = selected.length ? await readInputs(sourceCommit, selected, false, { ...input.inputAnalysis, prewarmAll: false }) : {}
  const targets: PlannedComponent[] = []
  if (request.channel === 'prod') {
    for (const id of selected) targets.push({ componentId: id, version: changed![id]!, inputSha256: current[id]!.sha256,
      reason: ['version changed in this main merge'], versionSource: 'declaration' })
  } else {
    for (const id of selected) {
      if (!versions[id]) throw new Error(`component version declaration missing: ${id}`)
      targets.push({ componentId: id, version: `${versions[id]}-test.${request.testIteration ?? input.buildNumber}`, inputSha256: current[id]!.sha256,
        reason: [request.scope === 'components' ? 'branch source ownership' : 'explicit publication scope'], versionSource: 'generated' })
    }
  }
  const plan: ComponentReleasePlan = { schemaVersion: 1, sourceCommit, request, registry: input.registry, buildNumber: input.buildNumber,
    ...(testSelection ? { testBasis: { mainCommit: testSelection.mainCommit, baseCommit: testSelection.baseCommit } } : {}),
    createdAt: new Date().toISOString(), operationKey: '', deliveryVersion: targets[0]?.version ?? '0.0.0', projectDefault: false, runtimes: [], new: targets, reuse: [] }
  plan.operationKey = componentPlanIdentity(plan)
  return checkedComponentReleasePlan(plan)
}
