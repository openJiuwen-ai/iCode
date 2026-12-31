// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { assertTrustedPublicationEnvironment, assertPinnedPublicationSource } from './publication-environment.js'
import { recoverComponentCandidates } from './recover-component-candidates.js'
const [planFile, output] = process.argv.slice(2)
if (!planFile || !output || process.argv.length !== 4) throw new Error('usage: recover-component-candidates-cli PLAN OUTPUT')
assertTrustedPublicationEnvironment()
const plan = JSON.parse(await readFile(planFile, 'utf8'))
await assertPinnedPublicationSource(plan.request)
if (plan.sourceCommit !== process.env.ICODE_GIT_COMMIT) throw new Error('candidate recovery requires the pinned plan source')
const telemetry = setupTelemetry({ serviceName: 'component-candidate-recovery' })
try {
  const { registry } = await npmRegistryArguments([], telemetry.observe)
  if (!registry) throw new Error('candidate recovery requires registry')
  const recovered = await recoverComponentCandidates(registry, plan)
  await writeFile(output, JSON.stringify({ recovered }), { flag: 'wx' })
  console.log(JSON.stringify({ recovered }))
} finally { await telemetry.shutdown() }
