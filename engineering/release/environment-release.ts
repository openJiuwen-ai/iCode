// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeFile } from 'node:fs/promises'
import { npmRegistryArguments } from './npm-registry-config.js'
import { fetchNpmReleaseCatalog, eligibleCatalogReleases } from './src/npm-release-catalog.js'
import { environmentReleaseView, assertEnvironmentCandidate } from './src/environment-releases.js'
import { assertCurrentMainCandidate } from './src/main-candidate.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'

const [action, environment, ...args] = process.argv.slice(2)
if (!['list', 'export', 'audit'].includes(action!) || !['dev', 'main', 'prod'].includes(environment!)) throw new Error('usage: environment-release list dev|main|prod [registry args] | export|audit main|prod ID NEW_FILE [registry args]')
const id = action !== 'list' ? args.shift() : undefined, output = action !== 'list' ? args.shift() : undefined
const telemetry = setupTelemetry({ serviceName: 'environment-release-view' })
try {
  const parsed = await npmRegistryArguments(args, telemetry.observe)
  if (!parsed.registry || parsed.args.length) throw new Error('explicit shared registry required')
  const current = await fetchNpmReleaseCatalog(parsed.registry, undefined, id ? { mainCandidateIds: [id], promotionIds: environment === 'prod' ? [id] : [] } : {})
  if (!current) throw new Error('publication catalog is unavailable')
  if (action === 'list') {
    const releases = environmentReleaseView(current.catalog, environment as 'dev' | 'main' | 'prod')
    console.log(JSON.stringify(environment === 'dev' ? { components: eligibleCatalogReleases(current.catalog, 'test'), combinations: releases } : releases, null, 2))
  }
  else {
    if (environment === 'dev' || !id || !output) throw new Error('export requires main|prod, exact release ID and a new output file')
    const candidate = current.catalog.environmentReleases?.main[id]
    if (!candidate) throw new Error('unknown admitted release')
    if (action === 'audit' && environment === 'prod' && !current.catalog.environmentReleases?.prod[id]) throw new Error('unknown historical production promotion')
    if (action === 'export') {
      assertCurrentMainCandidate(candidate)
      assertEnvironmentCandidate(candidate, current.catalog, environment as 'main' | 'prod')
    }
    await writeFile(output, JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ candidateId: candidate.id, combinationId: candidate.combination.id, output, ...(action === 'audit' ? { auditOnly: true } : {}) }))
  }
} finally { await telemetry.shutdown() }
