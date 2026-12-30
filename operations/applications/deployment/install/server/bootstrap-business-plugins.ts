// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { resolveRuntimeEnvironmentPlugins, assertEnvironmentComponentsAllowed } from '../../src/environment-plugins.js'
import { readBootstrapCandidates, requiredBootstrapCandidates } from './bootstrap-candidates.js'
import { requestJson } from '../../../../../framework/shared/http/http.js'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import { incomingContext, setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { context } from '@opentelemetry/api'
import { join } from 'node:path'

async function readForBootstrap() {
  const root = process.env.ICODE_DEPLOYMENT_ROOT
  if (!root) return readBootstrapCandidates(process.cwd())
  const journal = operationJournal(join(root, 'logs/server-install-operations'))
  const telemetry = setupTelemetry({ serviceName: 'server-installer', record: record => journal.record(record) })
  try {
    return await context.with(incomingContext({ traceparent: process.env.ICODE_INSTALL_TRACEPARENT }), () =>
      readBootstrapCandidates(process.cwd(), telemetry.observe))
  } finally {
    await telemetry.shutdown()
    await journal.close()
  }
}

const args = process.argv.slice(2)
const verifyOnly = args.length === 1 && args[0] === '--verify-only'
if (args.length && !verifyOnly) throw new Error('unexpected bootstrap arguments')
const businessUrl = process.env.ICODE_BUSINESS_MANAGEMENT_URL
const token = process.env.ICODE_BUSINESS_TOKEN
if (!businessUrl || !URL.canParse(businessUrl) || !token) throw new Error('ICODE_BUSINESS_MANAGEMENT_URL and ICODE_BUSINESS_TOKEN are required')
const policy = resolveRuntimeEnvironmentPlugins(process.env.ICODE_PLUGIN_POLICY === undefined ? undefined : JSON.parse(process.env.ICODE_PLUGIN_POLICY))
const ordered = requiredBootstrapCandidates(await readForBootstrap())
assertEnvironmentComponentsAllowed(ordered.map(item => item.release.componentId), policy.policy)
if (!verifyOnly) {
  for (const { release, bytes } of ordered) {
    await requestJson(`${businessUrl}/components/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
    })
  }
}

const components = await requestJson<Array<{ id: string; health: string }>>(`${businessUrl}/components`, { headers: { authorization: `Bearer ${token}` } })
for (const id of ordered.map(item => item.release.componentId)) {
  if (!components.some(component => component.id === id && component.health === 'healthy')) throw new Error(`${id} is not healthy after bootstrap`)
}
