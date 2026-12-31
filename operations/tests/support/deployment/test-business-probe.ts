// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadInstallation, parseClientEnvironment } from '../../../../framework/client/installation/src/management/installation.js'
import { probeAccountGroups } from '../../../applications/deployment/acceptance/account-groups.js'
import { acceptanceOptionalScenario } from './business-probes.js'
import type { BusinessOperation } from '../../../applications/deployment/environment-validation.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export async function probeTestBusiness(file: string, output: string) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink() || process.platform !== 'win32' && stat.mode & 0o077) throw new Error('private TEST probe input required')
  const input = JSON.parse(await readFile(file, 'utf8')) as { root: string; instance: string; nodeId: string; origin: string; username: string; password: string; directory: string; releases: string }
  const installation = await loadInstallation(input.root, 'test')
  const environment = parseClientEnvironment(await readFile(join(input.root, 'state/client.env'), 'utf8'))
  if (installation.binding.instance !== input.instance || input.instance === 'main' || environment.ICODE_NODE_ID !== input.nodeId
    || new URL(environment.ICODE_SERVER_URL!).origin !== new URL(input.origin).origin || !environment.ICODE_LOCAL_CREDENTIAL) throw new Error('TEST probe is connected to another client installation')
  const releases = JSON.parse(await readFile(input.releases, 'utf8')) as ReleaseManifest[]
  const operations: BusinessOperation[] = []
  const call = async (componentId: string, body: unknown, expected?: Omit<BusinessOperation, 'operationId'>) => {
    const operationId = randomUUID(), traceId = randomBytes(16).toString('hex'), spanId = randomBytes(8).toString('hex')
    const response = await fetch(`http://127.0.0.1:${installation.ports.core}/api/bundles/${componentId}/call`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}`, 'content-type': 'application/json', traceparent: `00-${traceId}-${spanId}-01`, 'x-icode-operation-id': operationId }, body: JSON.stringify(body),
    })
    const result = await response.json() as { result?: any; error?: string }
    if (!response.ok || result.error || result.result === undefined) throw new Error(`TEST business call failed: ${componentId}: ${result.error ?? response.status}`)
    if (expected) operations.push({ operationId, ...expected })
    return result.result
  }
  if ((await call('team-collaboration', { action: 'status' })).available !== true) throw new Error('default business plugin unavailable')
  const engine = (await call('agent-adapter-icode', { action: 'status' })).status
  if (!engine.installed || !engine.versionKnown || engine.discovery?.state === 'failed') throw new Error('TEST engine is missing or cannot be inspected')
  const workflow = await call('workflow-designer', { action: 'status' })
  if (workflow.version !== releases.find(item => item.componentId === 'workflow-designer')?.version) throw new Error('workflow plugin differs from frozen version')
  const workflows = await call('workflow-designer', { action: 'workflow.list', directory: input.directory })
  if (!Array.isArray(workflows.workflows) || !workflows.workflows.length) throw new Error('TEST engine returned no usable workflows')
  const optional = acceptanceOptionalScenario(true)
  await optional.probe(async (id, body) => ({ result: await call(id, body) }), releases.find(item => item.componentId === optional.componentId)!)
  if (await probeAccountGroups(call, input) !== input.nodeId) throw new Error('account bound another TEST device')
  await writeFile(output, JSON.stringify({ nodeId: input.nodeId, status: 'passed', engineVersion: engine.version, workflowCount: workflows.workflows.length,
    defaultPlugin: 'team-collaboration', optionalPlugin: optional.componentId, operations }, null, 2), { flag: 'wx', mode: 0o600, flush: true })
  return operations
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, output] = process.argv.slice(2)
  if (!file || !output) throw new Error('usage: test-business-probe.ts PRIVATE_CONFIG PRIVATE_RESULT')
  console.log(JSON.stringify(await probeTestBusiness(file, output)))
}
