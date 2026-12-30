// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { synchronizeInstallation, ApplicationRegistrationError } from './synchronize-installation.js'
import { prepareComponentBatch } from './prepare-component-batch.js'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve, join } from 'node:path'
import { parseReleaseRequest } from './src/release-request.js'
import { assertTrustedPublicationEnvironment, assertPinnedPublicationSource } from './publication-environment.js'
import { executeComponentPlan, writePublicationMetadata } from './execute-component-plan.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { operationJournal } from '../../observability/telemetry/src/operation-journal.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'

const [outputDirectory, ...raw] = process.argv.slice(2)
if (!outputDirectory) throw new Error('usage: publish-components OUTPUT_DIRECTORY --ref REF --channel CHANNEL --scope COMPONENTS [--resume-candidates]')
assertTrustedPublicationEnvironment()
const resume = raw.includes('--resume-candidates')
if (raw.filter(value => value === '--resume-candidates').length > 1) throw new Error('duplicate --resume-candidates')
const request = parseReleaseRequest(raw.filter(value => value !== '--resume-candidates'))
const sourceCommit = await assertPinnedPublicationSource(request)
const journal = process.env.ICODE_RELEASE_LOG_DIR ? operationJournal(resolve(process.env.ICODE_RELEASE_LOG_DIR)) : undefined
const telemetry = setupTelemetry({ serviceName: 'npm-release-publisher', record: record => {
  if (record.name === 'release.npm.publish' || record.name === 'release.npm.published' || record.attributes?.name === 'release.npm.publish' || record.status === 'error') journal?.record(record)
} })
try {
  const { registry: config, args } = await npmRegistryArguments([], telemetry.observe)
  if (!config || args.length) throw new Error('component batch requires an explicit registry')
  if (config.token) console.log(`::add-mask::${config.token}`)
  const buildNumber = process.env.ICODE_RELEASE_BUILD_NUMBER
  if (!/^[1-9]\d*$/.test(buildNumber ?? '')) throw new Error('original component batch run ID required')
  const { plan, planRef, previous, retained } = await prepareComponentBatch(config, request, sourceCommit, buildNumber!, resume, process.env.ICODE_RELEASE_PLAN_FILE)
  await mkdir(dirname(resolve(outputDirectory)), { recursive: true })
  console.log(`Frozen component batch: ${JSON.stringify({ sourceCommit, buildNumber, targets: plan.new.map(({ componentId, version }) => ({ componentId, version })) })}`)
  const receipt = await executeComponentPlan({ plan, config, outputDirectory, previous, retained, resume, planRef })
  console.log(JSON.stringify(receipt))
  if (receipt.components.some(item => item.status === 'failed')) process.exitCode = 1
  else {
    try {
      const installation = await synchronizeInstallation(plan, config, outputDirectory, resume)
      await writePublicationMetadata(join(outputDirectory, 'release-result.json'), { ...receipt, installation: { status: 'published', ...installation } })
    } catch (error) {
      await writePublicationMetadata(join(outputDirectory, 'release-result.json'), { ...receipt, installation: error instanceof ApplicationRegistrationError
        ? { status: 'published', ...error.installation, applications: { status: 'failed', error: 'application registration failed; retry the original publication' } }
        : { status: 'failed', error: 'installation synchronization failed; see Actions logs' } })
      throw error
    }
  }
} finally { await telemetry.shutdown(); await journal?.close() }
