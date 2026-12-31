// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { writePublicationMetadata } from './execute-component-plan.js'
import { readFile } from 'node:fs/promises'
import { publishApplicationVersions } from './publish-products.js'
import { runPublicationCommand } from './publication-command.js'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { operationJournal } from '../../observability/telemetry/src/operation-journal.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { publishNpmRelease } from './npm-publication.js'

import { assertTrustedPublicationEnvironment } from './publication-environment.js'
export { assertTrustedPublicationEnvironment } from './publication-environment.js'

const journal = operationJournal(resolve(process.env.ICODE_RELEASE_LOG_DIR ?? '.demo-data/logs/npm-publication'))
const telemetry = setupTelemetry({ serviceName: 'npm-release-publisher', record: record => {
  if (record.name === 'release.npm.publish' || record.name === 'release.npm.published'
    || record.attributes?.name === 'release.npm.publish' || record.status === 'error') journal.record(record)
} })
try {
  const request = await npmRegistryArguments(process.argv.slice(2), telemetry.observe)
  if (request.assembleOnly) {
    await runPublicationCommand(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./assemble-release.ts', import.meta.url)), ...request.args],
      { env: { ...process.env, ICODE_RELEASE_ASSEMBLY_ONLY: '1' }, maxBuffer: 16 * 1024 * 1024 })
  } else {
    assertTrustedPublicationEnvironment()
    const resumeCandidates = request.args.includes('--resume-candidates')
    if (request.args.filter(arg => arg === '--resume-candidates').length > 1) throw new Error('duplicate --resume-candidates')
    const result = await publishNpmRelease(request.registry!, request.args.filter(arg => arg !== '--resume-candidates'), { resumeCandidates })
    const planIndex = request.args.indexOf('--plan')
    let applications
    if ('combinationId' in result && result.combinationId) {
      let plan
      if (planIndex >= 0) plan = JSON.parse(await readFile(request.args[planIndex + 1]!, 'utf8'))
      else {
        const published = await fetchNpmReleaseCatalog(request.registry!, undefined, { includeCurrent: false, combinationIds: [result.combinationId] })
        const combination = published?.catalog.combinations[result.combinationId]
        if (!combination) throw new Error('full publication lost its frozen installation combination')
        plan = { sourceCommit: combination.source.commit, buildNumber: combination.source.buildNumber, createdAt: combination.createdAt,
          request: { ref: combination.source.ref, scope: combination.scope, channel: combination.version?.includes('-') ? 'test' as const : 'prod' as const } }
      }
      applications = await publishApplicationVersions(request.registry!, plan, result.combinationId)
      if (planIndex >= 0) await writePublicationMetadata(`${request.args[planIndex + 1]!}.products.json`, applications)
    }
    console.log(JSON.stringify({ ...result, ...applications }))
  }
} finally { await telemetry.shutdown(); await journal.close() }
