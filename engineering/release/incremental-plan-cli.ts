// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFile, writeFile } from 'node:fs/promises'
import { createIncrementalPlan, publicationOperationKey, sourceVersionDeclarations, sourceScopeComponents } from './incremental-plan.js'
import { parseReleaseRequest } from './src/release-request.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { fetchNpmReleaseCatalog, readNpmComponentHistory } from './src/npm-release-catalog.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'

type InputAnalysis = { cacheDirectory?: string; onMetrics?: (text: string) => void }
export function createReleasePlanner() {
  const telemetry = setupTelemetry({ serviceName: 'npm-release-planning' })
  return {
    async plan(root: string, args: string[], inputAnalysis?: InputAnalysis) {
      const input = await npmRegistryArguments(args, telemetry.observe)
      const metadataOnly = input.args[0] === '--metadata-only'
      const request = parseReleaseRequest(metadataOnly ? input.args.slice(1) : input.args)
      const sourceCommit = process.env.ICODE_GIT_COMMIT ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      const declarations = await sourceVersionDeclarations(sourceCommit)
      const full = ['all', 'catalog', 'client-full', 'server-full'].includes(request.scope)
      const components = full ? new Set([...sourceScopeComponents(request, sourceCommit).initial,
        ...(['all', 'client-full'].includes(request.scope) ? ['platform', 'bootstrap'] : []),
        ...(['all', 'server-full'].includes(request.scope) ? ['server-install'] : [])]) : undefined
      const previous = input.registry ? await fetchNpmReleaseCatalog(input.registry, undefined, {
        releases: Object.entries(declarations.components).filter(([id]) => !components || components.has(id)).map(([componentId, version]) => ({ componentId, version })),
        ...(components ? { currentComponentIds: [...components] } : {}),
        operationKeys: [publicationOperationKey(request, sourceCommit)], sourceRefs: [{ ref: request.ref, channel: request.channel }],
      }) : undefined
      const catalog = input.registry ? previous?.catalog ?? { schemaVersion: 2 as const, revision: '', releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} } : undefined
      const plan = await createIncrementalPlan(root, request, sourceCommit, { metadataOnly, inputAnalysis, ...(catalog ? { catalog } : {}),
        ...(input.registry && previous ? { resolveHistory: (ids: string[]) => readNpmComponentHistory(input.registry!, previous, ids) } : {}),
        ...(process.env.ICODE_RELEASE_BUILD_NUMBER ? { buildNumber: process.env.ICODE_RELEASE_BUILD_NUMBER } : {}) })
      if (input.registry && !previous) delete plan.npmCatalogRevision
      return { plan, summary: JSON.stringify({ new: plan.new.map(item => ({ id: item.componentId, version: item.version,
        source: { ref: plan.request.ref, commit: plan.sourceCommit }, reason: item.reason })),
        reused: plan.reuse.map(item => ({ id: item.componentId, version: item.version, source: item.reuse?.source, reason: item.reason })),
        baselineId: plan.baselineId, existingCombinationId: plan.existingCombinationId, deliveryVersion: plan.deliveryVersion }) }
    },
    close: () => telemetry.shutdown(),
  }
}

export async function planRelease(root: string, args: string[], inputAnalysis?: InputAnalysis) {
  const planner = createReleasePlanner()
  try { return await planner.plan(root, args, inputAnalysis) }
  finally { await planner.close() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, root, output, ...args] = process.argv.slice(2)
  if (action === 'plan') {
    if (!root || !output) throw new Error('usage: incremental-plan plan WORK_DIRECTORY OUTPUT_FILE --registry REGISTRY --ref REF --channel CHANNEL --scope SCOPE')
    const result = await planRelease(root, args)
    await writeFile(output, JSON.stringify(result.plan, null, 2), { flag: 'wx' })
    console.log(result.summary)
  } else if (action === 'show') {
    if (!root || output || args.length) throw new Error('usage: incremental-plan show PLAN_FILE')
    console.log(await readFile(root, 'utf8'))
  } else throw new Error('expected plan or show')
}
